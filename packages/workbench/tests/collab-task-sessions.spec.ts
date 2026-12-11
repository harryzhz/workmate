import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  LarkBotConfigSchema,
  type InboundLarkMessage,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, ensureOperatorAuth } from '../src/cli-support.js'
import {
  createLarkHttpHandler,
  dispatchLarkApiRequest,
  type ConnectionAdmitter,
} from '../src/http-api.js'
import { PeerCollabService } from '../src/peer/collab-service.js'
import { LocalPeerBus } from '../src/peer/local-bus.js'
import { normalizeApiRouteLabel } from '../src/routes/router.js'
import { SessionTitleGuard } from '../src/session-title-guard.js'
import {
  LarkSessionViewerService,
  LARK_VIEWER_PRINCIPAL_KIND,
} from '../src/session-viewer.js'
import { buildCollabTaskKey } from '../src/storage/collab-task-repo.js'
import { BridgeDatabase, DB_FILENAME } from '../src/storage/database.js'
import { ALL_MIGRATIONS, COLLAB_TASK_SESSIONS_MIGRATION } from '../src/storage/migrations/index.js'
import { LarkBridgeStore } from '../src/store.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

const execFileAsync = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const cliEntryPath = resolve(here, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []

function makeTempDir(prefix = 'workmate-collab-tasks-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeBot(id: string, name: string, appId: string, workDir: string) {
  return LarkBotConfigSchema.parse({
    id,
    name,
    larkAppId: appId,
    larkAppSecret: `sec_${id}`,
    defaultWorkingDir: workDir,
    groupAccessMode: 'all_joined',
    role: { enabled: true, name: `${name}角色`, systemPrompt: '' },
  })
}

function seedSquad(store: LarkBridgeStore, workDir: string) {
  const botA = store.upsertBot(makeBot('bot-a', 'Alpha', 'cli_a', workDir))
  const botB = store.upsertBot(makeBot('bot-b', 'Beta', 'cli_b', workDir))
  const botC = store.upsertBot(makeBot('bot-c', 'Gamma', 'cli_c', workDir))

  const team = store.upsertCollabTeam({
    id: 'team-dev',
    name: '核心交付小队',
    members: [
      { memberId: 'm-a', botId: 'bot-a', roleName: '主控', isCoordinator: true },
      { memberId: 'm-b', botId: 'bot-b', roleName: '开发', isCoordinator: false },
      { memberId: 'm-c', botId: 'bot-c', roleName: '验收', isCoordinator: false },
    ],
  })
  store.upsertCollabTeamBinding({
    chatId: 'oc_team',
    teamId: team.id,
    enabled: true,
    maxHops: 6,
  })

  store.upsertGroup({
    botId: 'bot-a',
    chatId: 'oc_team',
    chatName: '研发协作群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 6,
      peers: [
        { openId: 'ou_beta', larkAppId: 'cli_b', localBotId: 'bot-b', name: 'Beta', roleSummary: '开发' },
        { openId: 'ou_gamma', larkAppId: 'cli_c', localBotId: 'bot-c', name: 'Gamma', roleSummary: '验收' },
        { openId: 'ou_remote', larkAppId: 'cli_r', localBotId: '', name: 'RemotePeer', roleSummary: '跨机伙伴' },
      ],
    },
  })
  store.upsertGroup({
    botId: 'bot-b',
    chatId: 'oc_team',
    chatName: '研发协作群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 6,
      peers: [
        { openId: 'ou_alpha', larkAppId: 'cli_a', localBotId: 'bot-a', name: 'Alpha', roleSummary: '主控' },
        { openId: 'ou_gamma', larkAppId: 'cli_c', localBotId: 'bot-c', name: 'Gamma', roleSummary: '验收' },
      ],
    },
  })
  store.upsertGroup({
    botId: 'bot-c',
    chatId: 'oc_team',
    chatName: '研发协作群',
    enabled: true,
    collab: {
      enabled: true,
      maxHops: 6,
      peers: [
        { openId: 'ou_alpha', larkAppId: 'cli_a', localBotId: 'bot-a', name: 'Alpha', roleSummary: '主控' },
      ],
    },
  })
  store.upsertGroup({
    botId: 'bot-a',
    chatId: 'oc_plain',
    chatName: '日常单人群',
    enabled: true,
  })

  return { botA, botB, botC, team }
}

async function invokeHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  options: {
    readonly method?: string
    readonly url: string
    readonly headers?: Record<string, string>
    readonly body?: string
  },
): Promise<{ readonly status: number; readonly text: string; readonly json: Record<string, unknown> }> {
  const req = Readable.from(options.body ? [Buffer.from(options.body, 'utf8')] : []) as IncomingMessage
  req.method = options.method ?? 'GET'
  req.url = options.url
  req.headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  ;(req as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }

  let status = 200
  const chunks: Buffer[] = []
  const resEmitter = new EventEmitter()
  const res = Object.assign(resEmitter, {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code
      return res
    },
    flushHeaders() {},
    write(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      }
      return true
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      }
      res.writableEnded = true
      resEmitter.emit('finish')
      resEmitter.emit('close')
      return res
    },
  }) as unknown as ServerResponse

  await handler(req, res)
  const text = Buffer.concat(chunks).toString('utf8')
  let json: Record<string, unknown> = {}
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    json = {}
  }
  return { status, text, json }
}

describe('Collab Task Sessions (Migration v27, Repo, Runtime Wiring, Aggregation, Auth & CLI)', () => {
  it('applies Migration v27 with DQS=0 SQL safety and idempotent historical backfill while excluding P2P, plain chats, and unreplied listeners', () => {
    // 1. DQS=0 guard: migration SQL must contain zero double-quoted literals
    expect(COLLAB_TASK_SESSIONS_MIGRATION.sql).not.toContain('"')

    const dir = makeTempDir('workmate-v27-mig-')
    const dbPath = join(dir, DB_FILENAME)
    const now = 1_770_000_000_000
    const v26Migrations = ALL_MIGRATIONS.filter((m) => m.version <= 26)
    const legacyDb = new BridgeDatabase(dbPath, { migrations: v26Migrations })

    try {
      // Seed bots, collab team binding, groups, bindings, aliases, managed_sessions, and peer_collab_events in v26
      const botInsert = legacyDb.prepare(
        `INSERT INTO bots (id, lark_app_id, name, enabled, config_json, updated_at_ms)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      botInsert.run('bot-a', 'cli_a', 'Alpha', JSON.stringify({ agentPreset: 'agy' }), now)
      botInsert.run('bot-b', 'cli_b', 'Beta', JSON.stringify({ agentPreset: 'codex' }), now)
      botInsert.run('bot-c', 'cli_c', 'Gamma', JSON.stringify({ agentPreset: 'claude' }), now)

      legacyDb
        .prepare(
          `INSERT INTO collab_teams (id, name, config_json, created_at_ms, updated_at_ms)
           VALUES ('team-1', '研发小队', '{}', ?, ?)`,
        )
        .run(now, now)
      legacyDb
        .prepare(
          `INSERT INTO collab_team_group_bindings (chat_id, team_id, enabled, config_json, created_at_ms, updated_at_ms)
           VALUES ('oc_team', 'team-1', 1, '{}', ?, ?)`,
        )
        .run(now, now)
      legacyDb
        .prepare(
          `INSERT INTO groups (key, bot_id, chat_id, chat_name, enabled, listener_enabled, config_json, updated_at_ms)
           VALUES ('bot-a:oc_plain', 'bot-a', 'oc_plain', '普通单人群', 1, 0, '{}', ?)`,
        )
        .run(now)

      const insertBinding = legacyDb.prepare(
        `INSERT INTO session_bindings (
           route_key, bot_id, lark_app_id, chat_id, chat_type, session_id, workspace_name, working_dir,
           agent_preset, model, trigger, has_replied, created_at_ms, last_activity_ms
         ) VALUES (?, ?, ?, ?, ?, ?, 'ws', '/tmp/ws', ?, ?, ?, ?, ?, ?)`,
      )
      // Bot A started with om_root1 and got promoted via alias to omt_thread1
      insertBinding.run(
        'cli_a:oc_team:om_root1',
        'bot-a',
        'cli_a',
        'oc_team',
        'group',
        'sess-a-1',
        'agy',
        'model-a',
        'mention',
        1,
        now - 30_000,
        now - 10_000,
      )
      legacyDb
        .prepare(
          `INSERT INTO binding_aliases (alias_route_key, primary_route_key)
           VALUES ('cli_a:oc_team:omt_thread1', 'cli_a:oc_team:om_root1')`,
        )
        .run()

      // Bot B bound directly on omt_thread1
      insertBinding.run(
        'cli_b:oc_team:omt_thread1',
        'bot-b',
        'cli_b',
        'oc_team',
        'group',
        'sess-b-1',
        'codex',
        'model-b',
        'peer-collab',
        1,
        now - 15_000,
        now - 5_000,
      )

      // Never-replied listener in collab group -> MUST be excluded from both binding and managed_sessions backfill
      insertBinding.run(
        'cli_c:oc_team:omt_thread1',
        'bot-c',
        'cli_c',
        'oc_team',
        'group',
        'sess-c-silent',
        'claude',
        null,
        'listener',
        0,
        now - 12_000,
        now - 12_000,
      )

      // P2P binding -> MUST be excluded
      insertBinding.run(
        'cli_a:oc_dm:p2p',
        'bot-a',
        'cli_a',
        'oc_dm',
        'p2p',
        'sess-p2p',
        'agy',
        null,
        'p2p',
        1,
        now - 10_000,
        now - 10_000,
      )

      // Plain non-collab group binding -> MUST be excluded
      insertBinding.run(
        'cli_a:oc_plain:omt_plain',
        'bot-a',
        'cli_a',
        'oc_plain',
        'group',
        'sess-plain',
        'agy',
        null,
        'mention',
        1,
        now - 10_000,
        now - 10_000,
      )

      // Chat-scoped binding -> MUST NOT backfill task_anchor='chat'
      insertBinding.run(
        'cli_a:oc_team:chat',
        'bot-a',
        'cli_a',
        'oc_team',
        'group',
        'sess-chat-scope',
        'agy',
        null,
        'mention',
        1,
        now - 10_000,
        now - 10_000,
      )

      const insertManaged = legacyDb.prepare(
        `INSERT INTO managed_sessions (
           session_id, bot_id, chat_id, route_key, trigger,
           created_at_ms, last_activity_ms, archived_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      // Matching managed_sessions row for the never-replied listener (must NOT sneak into backfill!)
      insertManaged.run(
        'sess-c-silent',
        'bot-c',
        'oc_team',
        'cli_c:oc_team:omt_thread1',
        'listener',
        now - 12_000,
        now - 12_000,
        null,
      )
      // Archived historical member session in collab group -> MUST be backfilled with archived_at_ms preserved
      insertManaged.run(
        'sess-c-archived',
        'bot-c',
        'oc_team',
        'cli_c:oc_team:omt_thread1',
        'peer-collab',
        now - 25_000,
        now - 8_000,
        now - 7_000,
      )

      // Historical peer_collab_events row anchored on om_root1 -> MUST align to omt_thread1
      legacyDb
        .prepare(
          `INSERT INTO peer_collab_events (
             id, created_at_ms, kind, mode, chat_id, thread_anchor,
             from_bot_id, to_bot_id, hop_count, status, summary
           ) VALUES ('ev-hist-1', ?, 'handoff', 'local', 'oc_team', 'om_root1', 'bot-a', 'bot-b', 1, 'ok', '历史交棒')`,
        )
        .run(now - 18_000)
    } finally {
      legacyDb.close({ checkpoint: true })
    }

    const store = new LarkBridgeStore(dir)
    try {
      expect(store.getStorageStats().schemaVersion).toBe(27)

      const cols = (
        store.db.prepare('PRAGMA table_info(peer_collab_events)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(cols).toEqual(
        expect.arrayContaining([
          'from_session_id',
          'to_session_id',
          'thread_id',
          'trigger_message_id',
        ]),
      )

      const taskSessions = store.collabTaskRepo.listSessionsByTask('oc_team', 'omt_thread1')
      expect(taskSessions.map((s) => s.sessionId).sort()).toEqual([
        'sess-a-1',
        'sess-b-1',
        'sess-c-archived',
      ])
      expect(taskSessions.find((s) => s.sessionId === 'sess-a-1')?.threadId).toBe('omt_thread1')
      expect(taskSessions.find((s) => s.sessionId === 'sess-c-archived')?.archivedAtMs).toBe(
        now - 7_000,
      )

      // Excluded rows must NOT exist anywhere in collab_task_sessions
      const allSessionIds = (
        store.db.prepare('SELECT session_id FROM collab_task_sessions').all() as Array<{
          session_id: string
        }>
      ).map((r) => r.session_id)
      expect(allSessionIds).not.toContain('sess-c-silent')
      expect(allSessionIds).not.toContain('sess-p2p')
      expect(allSessionIds).not.toContain('sess-plain')
      expect(allSessionIds).not.toContain('sess-chat-scope')

      // Historical peer_collab_events anchor promoted from om_root1 -> omt_thread1
      const events = store.peerCollabRepo.listEventsByTask('oc_team', 'omt_thread1')
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        id: 'ev-hist-1',
        threadAnchor: 'omt_thread1',
        threadId: 'omt_thread1',
      })
    } finally {
      store.close()
    }
  })

  it('atomically promotes task anchors with conflict-safe merge on duplicate session_id and syncs peer_collab_events', () => {
    const dir = makeTempDir('workmate-promote-')
    const store = new LarkBridgeStore(dir)
    try {
      // Seed conflicting pair: (oc_team, om_root, sess-a) AND (oc_team, omt_100, sess-a) + non-conflicting sess-b
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'om_root',
        sessionId: 'sess-a',
        botId: 'bot-a',
        title: '核心架构评审',
        agentPreset: 'agy',
        model: 'gpt-5',
        originSenderName: 'Alex',
        firstTurnAtMs: 1_000,
        lastActivityMs: 2_500,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_100',
        sessionId: 'sess-a',
        botId: 'bot-a',
        title: '',
        agentPreset: 'agy',
        firstTurnAtMs: 1_800,
        lastActivityMs: 4_000,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'om_root',
        sessionId: 'sess-b',
        botId: 'bot-b',
        title: '实现 PR',
        agentPreset: 'codex',
        firstTurnAtMs: 2_200,
        lastActivityMs: 3_000,
      })
      store.recordPeerCollabEvent({
        id: 'ev-promote-1',
        createdAtMs: 2_000,
        kind: 'handoff',
        mode: 'local',
        chatId: 'oc_team',
        threadAnchor: 'om_root',
        fromBotId: 'bot-a',
        toBotId: 'bot-b',
        fromSessionId: 'sess-a',
        triggerMessageId: 'local_handoff_1',
        status: 'ok',
        summary: '交棒实现',
      })

      const result = store.promoteCollabTaskAnchor('oc_team', 'om_root', 'omt_100')
      expect(result.promotedSessions).toBe(1)
      expect(result.mergedConflicts).toBe(1)
      expect(result.promotedEvents).toBe(1)

      // Old anchor is completely drained
      expect(store.collabTaskRepo.listSessionsByTask('oc_team', 'om_root')).toHaveLength(0)

      // New anchor contains conflict-merged sess-a + migrated sess-b
      const promoted = store.collabTaskRepo.listSessionsByTask('oc_team', 'omt_100')
      expect(promoted).toHaveLength(2)
      const mergedA = promoted.find((s) => s.sessionId === 'sess-a')
      expect(mergedA).toMatchObject({
        taskAnchor: 'omt_100',
        threadId: 'omt_100',
        title: '核心架构评审',
        model: 'gpt-5',
        originSenderName: 'Alex',
        firstTurnAtMs: 1_000,
        lastActivityMs: 4_000,
      })
      expect(promoted.find((s) => s.sessionId === 'sess-b')).toMatchObject({
        taskAnchor: 'omt_100',
        threadId: 'omt_100',
      })

      // peer_collab_events updated atomically
      const syncedEvents = store.peerCollabRepo.listEventsByTask('oc_team', 'omt_100')
      expect(syncedEvents).toHaveLength(1)
      expect(syncedEvents[0]).toMatchObject({
        id: 'ev-promote-1',
        threadAnchor: 'omt_100',
        threadId: 'omt_100',
      })
    } finally {
      store.close()
    }
  })

  it('enforces admission, HAVING collab filter, sessionMode=chat topic isolation, token anti-double-count, ask duration, live overlay, and bounded retention', () => {
    const dir = makeTempDir('workmate-query-')
    const workDir = makeTempDir('workmate-query-ws-')
    const store = new LarkBridgeStore(dir)
    try {
      seedSquad(store, workDir)
      const now = 1_770_000_000_000

      // 1. Write admission: non-collab plain chat is rejected; collab/team chats and peer triggers are admitted
      expect(
        store.isCollabTaskSessionAdmitted({
          chatId: 'oc_plain',
          chatType: 'group',
          trigger: 'mention',
        }),
      ).toBe(false)
      expect(
        store.isCollabTaskSessionAdmitted({
          chatId: 'oc_team',
          chatType: 'group',
          trigger: 'mention',
        }),
      ).toBe(true)
      expect(
        store.isCollabTaskSessionAdmitted({
          chatId: 'oc_plain',
          chatType: 'group',
          trigger: 'peer-collab',
        }),
      ).toBe(true)
      expect(
        store.isCollabTaskSessionAdmitted({
          chatId: 'oc_plain',
          chatType: 'group',
          trigger: 'peer-ask',
        }),
      ).toBe(true)
      expect(
        store.isCollabTaskSessionAdmitted({
          chatId: 'oc_team',
          chatType: 'group',
          trigger: 'listener',
          isNeverRepliedListener: true,
        }),
      ).toBe(false)
      expect(
        store.isCollabTaskSessionAdmitted({ chatId: 'oc_team', chatType: 'p2p', trigger: 'p2p' }),
      ).toBe(false)

      // 2. Task A: zero-handoff dual-@ collaboration in same topic (bot-a + bot-b) -> MUST be included (bot_count >= 2)
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_dual',
        sessionId: 'sess-dual-a',
        botId: 'bot-a',
        title: '同话题双@联调',
        agentPreset: 'agy',
        firstTurnAtMs: now - 60_000,
        lastActivityMs: now - 20_000,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_dual',
        sessionId: 'sess-dual-b',
        botId: 'bot-b',
        title: '同话题双@联调',
        agentPreset: 'codex',
        firstTurnAtMs: now - 50_000,
        lastActivityMs: now - 10_000,
      })

      // 3. Task B: single local bot + cross-host handoff event -> MUST be included (has_collab_event = 1)
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_cross',
        sessionId: 'sess-cross-a',
        botId: 'bot-a',
        title: '跨机伙伴交棒任务',
        agentPreset: 'agy',
        firstTurnAtMs: now - 120_000,
        lastActivityMs: now - 30_000,
        archivedAtMs: now - 25_000,
      })
      store.recordPeerCollabEvent({
        id: 'ev-cross-1',
        createdAtMs: now - 40_000,
        kind: 'handoff',
        mode: 'feishu',
        chatId: 'oc_team',
        threadAnchor: 'omt_cross',
        threadId: 'omt_cross',
        fromBotId: 'bot-a',
        toOpenId: 'ou_remote',
        fromSessionId: 'sess-cross-a',
        triggerMessageId: 'om_feishu_1',
        status: 'ok',
        summary: '请跨机伙伴复核',
      })

      // 4. Task C: single-bot routine Q&A in collab group (1 bot, 0 collab events) -> MUST be excluded!
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_single_qa',
        sessionId: 'sess-solo-a',
        botId: 'bot-a',
        title: '日常单人问答',
        agentPreset: 'agy',
        firstTurnAtMs: now - 30_000,
        lastActivityMs: now - 5_000,
      })

      // 5. Task D & E: sessionMode=chat shared session participates in two separate topics without absorbing/bleeding
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_chat_1',
        sessionId: 'sess-chat-shared',
        botId: 'bot-a',
        sessionScope: 'chat',
        title: '话题一标题',
        agentPreset: 'agy',
        firstTurnAtMs: now - 500_000,
        lastActivityMs: now - 490_000,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_chat_1',
        sessionId: 'sess-chat-b1',
        botId: 'bot-b',
        agentPreset: 'codex',
        firstTurnAtMs: now - 498_000,
        lastActivityMs: now - 488_000,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_chat_2',
        sessionId: 'sess-chat-shared',
        botId: 'bot-a',
        sessionScope: 'chat',
        title: '',
        agentPreset: 'agy',
        firstTurnAtMs: now - 100_000,
        lastActivityMs: now - 90_000,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_chat_2',
        sessionId: 'sess-chat-b2',
        botId: 'bot-b',
        agentPreset: 'codex',
        firstTurnAtMs: now - 98_000,
        lastActivityMs: now - 88_000,
      })

      // Title writeback on chat-scoped session must NOT clobber existing topic 1 title, only fill empty topic 2
      store.updateCollabTaskTitleBySessionId('sess-chat-shared', '话题二新标题')
      expect(
        store.collabTaskRepo
          .listSessionsByTask('oc_team', 'omt_chat_1')
          .find((s) => s.sessionId === 'sess-chat-shared')?.title,
      ).toBe('话题一标题')
      expect(
        store.collabTaskRepo
          .listSessionsByTask('oc_team', 'omt_chat_2')
          .find((s) => s.sessionId === 'sess-chat-shared')?.title,
      ).toBe('话题二新标题')

      // Touching chat-scoped session without taskAnchor must NOT bump topic 1 lastActivityMs
      store.touchCollabTaskSessionActivity('sess-chat-shared', now)
      expect(
        store.collabTaskRepo
          .listSessionsByTask('oc_team', 'omt_chat_1')
          .find((s) => s.sessionId === 'sess-chat-shared')?.lastActivityMs,
      ).toBe(now - 490_000)

      // 6. Telemetry anti-double-count + peer_ask duration_ms + chat-scoped window isolation
      const insertTel = store.db.prepare(
        `INSERT INTO telemetry_usage_events (
           id, timestamp_ms, bot_id, chat_id, session_id, record_kind, trigger, outcome,
           input_tokens, output_tokens, total_tokens, tool_calls, latency_ms, exec_ms
         ) VALUES (?, ?, ?, 'oc_team', ?, ?, 'mention', ?, ?, ?, ?, ?, ?, ?)`,
      )
      // sess-dual-a: 1 llm_step (1200 tokens, 3 tool_calls), 1 turn (bogus 99999 tokens MUST be ignored; exec_ms=4200 preferred over latency_ms=6000),
      // 1 triage (8888 tokens, 777 exec_ms MUST be ignored), 1 proactive (exec_ms=null -> fallback latency_ms=1300)
      insertTel.run('t1', now - 55_000, 'bot-a', 'sess-dual-a', 'llm_step', 'completed', 800, 400, 1200, 3, 900, 900)
      insertTel.run('t2', now - 45_000, 'bot-a', 'sess-dual-a', 'turn', 'replied', 50000, 49999, 99999, 99, 6000, 4200)
      insertTel.run('t3', now - 44_000, 'bot-a', 'sess-dual-a', 'triage', 'skip', 4000, 4888, 8888, 0, 777, 777)
      insertTel.run('t4', now - 35_000, 'bot-a', 'sess-dual-a', 'proactive', 'replied', 0, 0, 0, 0, 1300, null)

      // peer_ask child session attached to omt_dual
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_dual',
        sessionId: 'sess-dual-ask',
        botId: 'bot-c',
        roleKind: 'peer_ask',
        parentSessionId: 'sess-dual-a',
        agentPreset: 'claude',
        firstTurnAtMs: now - 30_000,
        lastActivityMs: now - 27_500,
        archivedAtMs: now - 27_500,
      })
      insertTel.run('t5', now - 29_000, 'bot-c', 'sess-dual-ask', 'llm_step', 'completed', 300, 100, 400, 1, 2000, 2000)
      store.recordPeerCollabEvent({
        id: 'ev-ask-dual',
        createdAtMs: now - 27_500,
        kind: 'ask',
        mode: 'local',
        chatId: 'oc_team',
        threadAnchor: 'omt_dual',
        threadId: 'omt_dual',
        fromBotId: 'bot-a',
        toBotId: 'bot-c',
        fromSessionId: 'sess-dual-a',
        toSessionId: 'sess-dual-ask',
        triggerMessageId: 'ask_1',
        durationMs: 2500,
        status: 'ok',
        summary: '快问核对',
      })

      // Chat-scoped telemetry: tokens at topic 1 window vs topic 2 window must stay isolated
      insertTel.run('tc1', now - 495_000, 'bot-a', 'sess-chat-shared', 'llm_step', 'completed', 100, 50, 150, 1, 500, 500)
      insertTel.run('tc2', now - 95_000, 'bot-a', 'sess-chat-shared', 'llm_step', 'completed', 600, 300, 900, 2, 800, 800)

      // List all tasks
      const listed = store.listCollabTasks(
        { status: 'all', window: '7d', nowMs: now },
        { runningSessionIds: new Set(['sess-dual-b']), activeAsks: [] },
      )
      expect(listed.tasks.map((t) => t.taskAnchor)).toEqual([
        'omt_dual',
        'omt_cross',
        'omt_chat_2',
        'omt_chat_1',
      ])
      // Single-bot routine Q&A excluded
      expect(listed.tasks.some((t) => t.taskAnchor === 'omt_single_qa')).toBe(false)

      // Verify exact Task A metrics & live overlay
      const dual = listed.tasks.find((t) => t.taskAnchor === 'omt_dual')!
      expect(dual.teamId).toBe('team-dev')
      expect(dual.teamName).toBe('核心交付小队')
      expect(dual.totalTokens).toBe(1600) // 1200 + 400 (NO 99999 turn / 8888 triage double-count!)
      expect(dual.toolCalls).toBe(4) // 3 + 1
      expect(dual.execDurationMs).toBe(4200 + 1300 + 2500) // turn exec_ms + proactive latency_ms + peer_ask duration_ms
      expect(dual.wallSpanMs).toBe(dual.lastActivityMs - dual.firstTurnAtMs)
      expect(dual.askCount).toBe(1)
      expect(dual.status).toBe('running')
      expect(dual.runningBotNames).toEqual(['Beta'])
      expect(dual.participants.find((p) => p.sessionId === 'sess-dual-b')?.live).toBe(true)
      expect(dual.participants.find((p) => p.sessionId === 'sess-dual-a')?.live).toBe(false)
      expect(dual.participants.find((p) => p.sessionId === 'sess-dual-ask')?.execDurationMs).toBe(2500)

      // Verify archived status on cross-host task
      const cross = listed.tasks.find((t) => t.taskAnchor === 'omt_cross')!
      expect(cross.status).toBe('archived')
      expect(cross.handoffCount).toBe(1)

      // Verify chat-scoped telemetry isolation
      expect(listed.tasks.find((t) => t.taskAnchor === 'omt_chat_1')?.totalTokens).toBe(150)
      expect(listed.tasks.find((t) => t.taskAnchor === 'omt_chat_2')?.totalTokens).toBe(900)

      // Filter by botId='bot-b' MUST preserve ALL teammates (including bot-a & bot-c) inside returned task
      const filteredByBot = store.listCollabTasks({ botId: 'bot-b', status: 'all', nowMs: now })
      const dualForB = filteredByBot.tasks.find((t) => t.taskAnchor === 'omt_dual')!
      expect(dualForB.participants.map((p) => p.botId)).toEqual(['bot-a', 'bot-b', 'bot-c'])

      // Status='active' excludes archived cross-host task
      const activeOnly = store.listCollabTasks({ status: 'active', nowMs: now })
      expect(activeOnly.tasks.some((t) => t.taskAnchor === 'omt_cross')).toBe(false)

      // 7. Bounded trim & 90-day retention pruning
      const trimmed = store.collabTaskRepo.trimExcess(3)
      expect(trimmed).toBeGreaterThan(0)
      const countRow = store.db
        .prepare('SELECT COUNT(*) AS cnt FROM collab_task_sessions')
        .get() as { cnt: number }
      expect(countRow.cnt).toBe(3)

      const pruned = store.pruneOldCollabTaskSessions(now + 100 * 24 * 60 * 60_000)
      expect(pruned).toBe(3)
    } finally {
      store.close()
    }
  })

  it('guarantees zero-race local handoff event persistence, exact multi-round trigger_message_id backfill, cross-host feishu handoff, peer ask recording, and SessionTitleGuard sync', async () => {
    const dir = makeTempDir('workmate-runtime-wiring-')
    const workDir = makeTempDir('workmate-runtime-ws-')
    const store = new LarkBridgeStore(dir)
    try {
      seedSquad(store, workDir)
      const transportA = {
        state: { botOpenId: 'ou_alpha' },
        sendProactiveMessage: vi.fn(async () => ({
          messageId: 'om_feishu_sent_1',
          threadId: 'omt_remote_promoted',
        })),
      } as unknown as LarkBotTransport
      const transportB = {
        state: { botOpenId: 'ou_beta' },
        sendProactiveMessage: vi.fn(),
      } as unknown as LarkBotTransport

      const connections = {
        listBotStatuses: vi.fn(() => [
          { botId: 'bot-a', larkAppId: 'cli_a', name: 'Alpha', enabled: true, connected: true, botOpenId: 'ou_alpha', activeBindings: 0 },
          { botId: 'bot-b', larkAppId: 'cli_b', name: 'Beta', enabled: true, connected: true, botOpenId: 'ou_beta', activeBindings: 0 },
        ]),
        getTransport: vi.fn((id: string) =>
          id === 'bot-a' ? transportA : id === 'bot-b' ? transportB : undefined,
        ),
        transportFor: vi.fn((b: { id: string }) => (b.id === 'bot-a' ? transportA : transportB)),
      }

      // Track whether peer_collab_events row ALREADY exists BEFORE inbound.handleInbound resolves (zero-race!)
      const observedInInbound: Array<{
        readonly msgId: string
        readonly eventAlreadyPersisted: boolean
        readonly fromSessionId?: string
      }> = []

      const inbound = {
        handleInbound: vi.fn(async (botId: string, _t: unknown, msg: InboundLarkMessage) => {
          const matching = store
            .listPeerCollabEvents({ chatId: msg.chatId, limit: 20 })
            .find((e) => e.triggerMessageId === msg.messageId && e.toBotId === botId)
          observedInInbound.push({
            msgId: msg.messageId,
            eventAlreadyPersisted: Boolean(matching),
            fromSessionId: matching?.fromSessionId,
          })
        }),
        getExecutingTurnContext: vi.fn((sid: string) =>
          sid === 'sess-parent-a'
            ? {
                botId: 'bot-a',
                larkAppId: 'cli_a',
                chatId: 'oc_team',
                chatType: 'group' as const,
                trigger: 'mention' as const,
                senderOpenId: 'ou_human',
                senderName: 'Alex',
                routeKey: 'cli_a:oc_team:omt_flow_1',
                messageId: 'om_u_1',
                threadId: 'omt_flow_1',
                replyMode: 'new-topic' as const,
                replyInThread: true,
              }
            : undefined,
        ),
        registerEphemeralExecutingContext: vi.fn(() => () => {}),
        getSessionCancelSignal: vi.fn(() => undefined),
      }

      const facade = {
        resolveCliSessionIdentity: (raw?: string) => ({
          ...(raw?.trim() ? { canonicalSessionId: raw.trim() } : {}),
          provided: Boolean(raw?.trim()),
          unresolved: false,
          ...(raw?.trim() ? { rawSessionId: raw.trim() } : {}),
        }),
        resolveAgentContext: (sid?: string) =>
          sid === 'sess-parent-a'
            ? {
                bound: true,
                botId: 'bot-a',
                chatId: 'oc_team',
                chatType: 'group',
                routeKey: 'cli_a:oc_team:omt_flow_1',
                threadId: 'omt_flow_1',
                rootId: 'om_u_1',
                messageId: 'om_u_1',
                sessionId: 'sess-parent-a',
              }
            : { bound: false },
      }

      const collabService = new PeerCollabService({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
        store,
        connections: connections as never,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
      })

      let observedAskDuringTurn: { ephemeralSessionId?: string; rowExists: boolean } | undefined
      const sessions = {
        acquireAgent: vi.fn(async () => ({
          sessionId: 'sess-ask-ephemeral-1',
          agent: { session: { id: 'sess-ask-ephemeral-1' } },
          lockKey: 'lock-ask-1',
        })),
        disposeEphemeral: vi.fn(async () => {}),
      }

      const bus = new LocalPeerBus({
        ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, on: () => () => {} } as never,
        store,
        connections: connections as never,
        sessions: sessions as never,
        shutdownSignal: new AbortController().signal,
        getFacade: () => facade as never,
        getInbound: () => inbound as never,
        getCollabService: () => collabService,
        runTurn: vi.fn(async () => {
          const active = bus.listActiveAsks()
          const askRow = store.collabTaskRepo
            .listSessionsByTask('oc_team', 'omt_flow_1')
            .find((s) => s.sessionId === 'sess-ask-ephemeral-1')
          observedAskDuringTurn = {
            ephemeralSessionId: active[0]?.ephemeralSessionId,
            rowExists: Boolean(askRow && askRow.roleKind === 'peer_ask'),
          }
          return '已核查：接口兼容。'
        }),
      })
      collabService.attachLocalBus(bus)

      // 1. Two local handoff rounds A -> B in the same topic (simulates multi-round A -> B -> A -> B)
      const makeSourceMsg = (
        messageId: string,
        opts: { readonly threadId?: string; readonly rootId?: string } = {},
      ): InboundLarkMessage => ({
        botId: 'bot-a',
        larkAppId: 'cli_a',
        messageId,
        chatId: 'oc_team',
        chatType: 'group',
        ...(opts.rootId ? { rootId: opts.rootId } : {}),
        ...(opts.threadId ? { threadId: opts.threadId } : {}),
        msgType: 'text',
        senderOpenId: 'ou_human',
        senderType: 'user',
        text: '请完成开发',
        rawContent: '{}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      await collabService.dispatchStagedHandoff({
        bot: store.getBot('bot-a')!,
        transport: transportA,
        msg: makeSourceMsg('om_root_flow', { threadId: 'omt_flow_1' }),
        decision: { replyMode: 'new-topic' },
        traceId: 'trace-r1',
        sessionId: 'sess-a-r1',
        deliveredRouteKey: 'cli_a:oc_team:omt_flow_1',
        replyText: '第一轮主回复',
        hopIndex: 0,
        pending: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          targetLocalBotId: 'bot-b',
          targetAppId: 'cli_b',
          mode: 'local',
          summary: '第一轮交棒实现',
          artifacts: [],
          files: [],
          stagedAtMs: Date.now(),
        },
      })
      await collabService.dispatchStagedHandoff({
        bot: store.getBot('bot-a')!,
        transport: transportA,
        msg: makeSourceMsg('om_root_flow', { threadId: 'omt_flow_1' }),
        decision: { replyMode: 'new-topic' },
        traceId: 'trace-r2',
        sessionId: 'sess-a-r2',
        deliveredRouteKey: 'cli_a:oc_team:omt_flow_1',
        replyText: '第二轮主回复',
        hopIndex: 2,
        pending: {
          targetOpenId: 'ou_beta',
          targetName: 'Beta',
          targetLocalBotId: 'bot-b',
          targetAppId: 'cli_b',
          mode: 'local',
          summary: '第二轮交棒修复',
          artifacts: [],
          files: [],
          stagedAtMs: Date.now(),
        },
      })

      // Zero-race assertion: BOTH handoff events were ALREADY persisted before inbound.handleInbound ran!
      expect(observedInInbound).toHaveLength(2)
      expect(observedInInbound[0]).toMatchObject({
        eventAlreadyPersisted: true,
        fromSessionId: 'sess-a-r1',
      })
      expect(observedInInbound[1]).toMatchObject({
        eventAlreadyPersisted: true,
        fromSessionId: 'sess-a-r2',
      })

      // No duplicate handoff rows (PeerCollabService skipped double-recording when eventRecorded=true)
      const localEvents = store.peerCollabRepo.listEventsByTask('oc_team', 'omt_flow_1')
      expect(localEvents).toHaveLength(2)

      // Out-of-order backfill (round 2 backfills BEFORE round 1): exact trigger_message_id match prevents cross-wiring!
      expect(
        store.backfillPeerCollabTargetSession({
          chatId: 'oc_team',
          toBotId: 'bot-b',
          triggerMessageId: observedInInbound[1]!.msgId,
          toSessionId: 'sess-b-r2',
        }),
      ).toBe(1)
      expect(
        store.backfillPeerCollabTargetSession({
          chatId: 'oc_team',
          toBotId: 'bot-b',
          triggerMessageId: observedInInbound[0]!.msgId,
          toSessionId: 'sess-b-r1',
        }),
      ).toBe(1)

      const afterBackfill = store.peerCollabRepo.listEventsByTask('oc_team', 'omt_flow_1')
      expect(afterBackfill[0]).toMatchObject({
        fromSessionId: 'sess-a-r1',
        toSessionId: 'sess-b-r1',
        triggerMessageId: observedInInbound[0]!.msgId,
      })
      expect(afterBackfill[1]).toMatchObject({
        fromSessionId: 'sess-a-r2',
        toSessionId: 'sess-b-r2',
        triggerMessageId: observedInInbound[1]!.msgId,
      })

      // 2. Cross-host feishu handoff records fromSessionId, triggerMessageId=sent.messageId & promotes anchor to sent.threadId
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'om_remote_root',
        sessionId: 'sess-remote-origin',
        botId: 'bot-a',
        agentPreset: 'agy',
        firstTurnAtMs: Date.now() - 1000,
        lastActivityMs: Date.now(),
      })
      await collabService.dispatchStagedHandoff({
        bot: store.getBot('bot-a')!,
        transport: transportA,
        msg: makeSourceMsg('om_remote_root'),
        decision: { replyMode: 'new-topic' },
        traceId: 'trace-remote',
        sessionId: 'sess-remote-origin',
        deliveredRouteKey: 'cli_a:oc_team:om_remote_root',
        replyText: '已交付，交棒跨机伙伴复核',
        hopIndex: 0,
        pending: {
          targetOpenId: 'ou_remote',
          targetName: 'RemotePeer',
          mode: 'feishu',
          summary: '请跨机伙伴复核 PR',
          artifacts: [],
          files: [],
          stagedAtMs: Date.now(),
        },
      })
      const remoteEvents = store.peerCollabRepo.listEventsByTask('oc_team', 'omt_remote_promoted')
      expect(remoteEvents).toHaveLength(1)
      expect(remoteEvents[0]).toMatchObject({
        mode: 'feishu',
        fromSessionId: 'sess-remote-origin',
        triggerMessageId: 'om_feishu_sent_1',
        threadAnchor: 'omt_remote_promoted',
        threadId: 'omt_remote_promoted',
      })
      // Anchor of origin session was also promoted from om_remote_root -> omt_remote_promoted
      expect(
        store.collabTaskRepo.listSessionsByTask('oc_team', 'omt_remote_promoted')[0]?.sessionId,
      ).toBe('sess-remote-origin')

      // 3. peer ask writes both from_session_id & to_session_id + collab_task_sessions(role_kind='peer_ask')
      const askRes = await bus.executePeerAsk({
        sessionId: 'sess-parent-a',
        to: 'Beta',
        question: '核查接口兼容性',
        enforceCliScope: true,
      })
      expect(askRes.answer).toBe('已核查：接口兼容。')
      expect(observedAskDuringTurn).toEqual({
        ephemeralSessionId: 'sess-ask-ephemeral-1',
        rowExists: true,
      })
      const askSessionRow = store.collabTaskRepo
        .listSessionsByTask('oc_team', 'omt_flow_1')
        .find((s) => s.sessionId === 'sess-ask-ephemeral-1')
      expect(askSessionRow).toMatchObject({
        roleKind: 'peer_ask',
        parentSessionId: 'sess-parent-a',
        botId: 'bot-b',
      })
      expect(askSessionRow?.archivedAtMs).toBeTypeOf('number')

      const askEvent = store.peerCollabRepo
        .listEventsByTask('oc_team', 'omt_flow_1')
        .find((e) => e.kind === 'ask')
      expect(askEvent).toMatchObject({
        fromSessionId: 'sess-parent-a',
        toSessionId: 'sess-ask-ephemeral-1',
        threadAnchor: 'omt_flow_1',
        threadId: 'omt_flow_1',
        status: 'ok',
      })
      expect(askEvent?.triggerMessageId).toBeTruthy()

      // 4. SessionTitleGuard silently syncs clean & repaired titles into collab_task_sessions
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_flow_1',
        sessionId: 'sess-title-sync',
        botId: 'bot-a',
        agentPreset: 'agy',
        firstTurnAtMs: Date.now(),
        lastActivityMs: Date.now(),
      })
      const listeners: Array<(session: Session, event: SessionEvent) => void> = []
      const fakeTitleService = { rename: vi.fn(), get: vi.fn(() => ({ title: '' })) }
      const fakeCtx = {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: (key: string) => (key === 'sessionTitle' ? fakeTitleService : undefined),
        on: (_ev: string, fn: (session: Session, event: SessionEvent) => void) => {
          listeners.push(fn)
          return () => {}
        },
      } as unknown as Context
      const guard = new SessionTitleGuard(
        fakeCtx,
        store,
        { listWorkspaceSessionIds: () => [] } as unknown as WorkspaceGrouping,
        async () => true,
      )
      guard.install()

      const fakeSession = {
        id: 'sess-title-sync',
        snapshotEvents: () => [
          {
            type: 'user/message',
            data: { content: [{ type: 'text', text: '<user_message>修复长会话截断问题</user_message>' }] },
          },
        ],
      } as unknown as Session

      // Polluted title triggers repair + writeback
      listeners[0]!(fakeSession, {
        type: 'session/title',
        data: { title: '<lark_context bot_id="bot-a">noise' },
      } as unknown as SessionEvent)
      expect(
        store.collabTaskRepo
          .listSessionsByTask('oc_team', 'omt_flow_1')
          .find((s) => s.sessionId === 'sess-title-sync')?.title,
      ).toBe('修复长会话截断问题')

      // Clean title updates directly
      listeners[0]!(fakeSession, {
        type: 'session/title',
        data: { title: '小队协作任务聚合后端实现' },
      } as unknown as SessionEvent)
      expect(
        store.collabTaskRepo
          .listSessionsByTask('oc_team', 'omt_flow_1')
          .find((s) => s.sessionId === 'sess-title-sync')?.title,
      ).toBe('小队协作任务聚合后端实现')
    } finally {
      store.close()
    }
  })

  it('enforces console_admin auth (allowing owner/operator/admin-CLI, rejecting lark-viewer and regular CLI with 403), validates batch-preview limit, normalizes route labels, and runs CLI session collab subcommands', async () => {
    const dir = makeTempDir('workmate-http-cli-')
    const workDir = makeTempDir('workmate-http-cli-ws-')
    const store = new LarkBridgeStore(dir)
    const cliAuth = ensureCliAuthEndpoint(dir, 'http://127.0.0.1:3980')
    const operatorAuth = ensureOperatorAuth(dir)
    const viewerService = new LarkSessionViewerService(dir, { publicBaseUrl: 'http://127.0.0.1:3980' })

    try {
      seedSquad(store, workDir)
      const now = Date.now()
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_api_1',
        sessionId: 'sess-api-a',
        botId: 'bot-a',
        title: '协作任务接口验收',
        agentPreset: 'agy',
        firstTurnAtMs: now - 20_000,
        lastActivityMs: now - 5_000,
      })
      store.upsertCollabTaskSession({
        chatId: 'oc_team',
        taskAnchor: 'omt_api_1',
        sessionId: 'sess-api-b',
        botId: 'bot-b',
        title: '协作任务接口验收',
        agentPreset: 'codex',
        firstTurnAtMs: now - 15_000,
        lastActivityMs: now - 2_000,
      })
      store.recordPeerCollabEvent({
        id: 'ev-api-1',
        createdAtMs: now - 16_000,
        kind: 'handoff',
        mode: 'local',
        chatId: 'oc_team',
        threadAnchor: 'omt_api_1',
        threadId: 'omt_api_1',
        fromBotId: 'bot-a',
        toBotId: 'bot-b',
        fromSessionId: 'sess-api-a',
        toSessionId: 'sess-api-b',
        triggerMessageId: 'local_handoff_api_1',
        status: 'ok',
        summary: '交棒验收',
      })

      const taskKey = buildCollabTaskKey('oc_team', 'omt_api_1')
      const fakeCtx = {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => undefined,
        sessions: {
          get: vi.fn((sid: string) =>
            sid === 'sess-api-a' || sid === 'sess-api-b'
              ? {
                  header: { createdAt: now - 20_000, cwd: workDir, agentPreset: 'agy' },
                  snapshotEvents: () => [
                    {
                      type: 'user/message',
                      seq: 0,
                      time: now - 19_000,
                      data: { id: `u-${sid}`, role: 'user', content: [{ type: 'text', text: `hello ${sid}` }] },
                    },
                    {
                      type: 'assistant/message',
                      seq: 1,
                      time: now - 18_000,
                      data: { id: `a-${sid}`, role: 'assistant', content: [{ type: 'text', text: `reply ${sid}` }] },
                    },
                  ],
                }
              : undefined,
          ),
        },
      } as unknown as Context

      // Enable admin CLI control on bot-a for testing Admin CLI principal alongside Owner Web & Host Operator
      store.upsertBot({
        ...store.getBot('bot-a')!,
        adminUsers: ['ou_admin'],
        adminCliControlEnabled: true,
      })

      const manager = {
        ctx: fakeCtx,
        store,
        cliAuth,
        operatorAuth,
        sessionViewer: viewerService,
        inbound: {
          getExecutingTurnContext: (sid: string) =>
            sid === 'sess-admin-cli'
              ? {
                  botId: 'bot-a',
                  larkAppId: 'cli_a',
                  chatId: 'oc_team',
                  chatType: 'group' as const,
                  trigger: 'mention' as const,
                  senderOpenId: 'ou_admin',
                  senderType: 'user' as const,
                  batchAllHuman: true,
                  batchSenderOpenIds: ['ou_admin'],
                  routeKey: 'cli_a:oc_team:omt_api_1',
                  messageId: 'om_admin_1',
                  replyMode: 'new-topic' as const,
                  replyInThread: true,
                }
              : undefined,
        },
        resolveCliSessionIdentity: (raw?: string) => ({
          ...(raw?.trim() ? { canonicalSessionId: raw.trim() } : {}),
          provided: Boolean(raw?.trim()),
          unresolved: false,
          ...(raw?.trim() ? { rawSessionId: raw.trim() } : {}),
        }),
        recordApiTiming: vi.fn(),
        listCollabTasks: (opts: Parameters<LarkBridgeStore['listCollabTasks']>[0]) =>
          store.listCollabTasks(opts),
        getCollabTaskDetail: (key: string) => store.getCollabTaskDetail(key),
      } as unknown as LarkBridgeManager

      // 1. Route label normalization
      expect(normalizeApiRouteLabel('GET', ['collab', 'tasks'])).toBe('GET /collab/tasks')
      expect(normalizeApiRouteLabel('GET', ['collab', 'tasks', taskKey])).toBe(
        'GET /collab/tasks/:taskKey',
      )
      expect(normalizeApiRouteLabel('POST', ['sessions', 'batch-preview'])).toBe(
        'POST /sessions/batch-preview',
      )

      // 2. Owner Web / Host Operator / Admin CLI allowed (200)
      const ownerList = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'GET',
        path: '/collab/tasks?window=7d&status=all',
        principalKind: 'owner',
        isCliAuthenticated: false,
      })
      expect(ownerList.status).toBe(200)
      expect((ownerList.payload as { tasks: Array<{ taskKey: string }> }).tasks[0]?.taskKey).toBe(
        taskKey,
      )

      const operatorDetail = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'GET',
        path: `/collab/tasks/${encodeURIComponent(taskKey)}`,
        isCliAuthenticated: false,
        isOperatorAuthenticated: true,
      })
      expect(operatorDetail.status).toBe(200)

      const adminDetail = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'GET',
        path: `/collab/tasks/${encodeURIComponent(taskKey)}`,
        isCliAuthenticated: true,
        sessionId: 'sess-admin-cli',
        principalKind: 'cli',
      })
      expect(adminDetail.status).toBe(200)
      expect(
        (adminDetail.payload as { task: { collabEvents: unknown[]; participants: unknown[] } }).task,
      ).toMatchObject({
        taskKey,
      })

      const batchOk = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'POST',
        path: '/sessions/batch-preview',
        principalKind: 'owner',
        isCliAuthenticated: false,
        body: { sessionIds: ['sess-api-a', 'sess-api-b', 'sess-api-a'], maxEvents: 200 },
      })
      expect(batchOk.status).toBe(200)
      const previews = (batchOk.payload as { previews: Record<string, { found: boolean }> }).previews
      expect(Object.keys(previews).sort()).toEqual(['sess-api-a', 'sess-api-b'])
      expect(previews['sess-api-a']?.found).toBe(true)

      // 3. batch-preview >12 IDs or empty rejected with 400; missing task returns 404
      const tooMany = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'POST',
        path: '/sessions/batch-preview',
        principalKind: 'owner',
        isCliAuthenticated: false,
        body: { sessionIds: Array.from({ length: 13 }, (_, i) => `sess-${i}`) },
      })
      expect(tooMany.status).toBe(400)

      const missingIdsBatch = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'POST',
        path: '/sessions/batch-preview',
        principalKind: 'owner',
        isCliAuthenticated: false,
        body: {},
      })
      expect(missingIdsBatch.status).toBe(400)

      const emptyBatch = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'POST',
        path: '/sessions/batch-preview',
        principalKind: 'owner',
        isCliAuthenticated: false,
        body: { sessionIds: [] },
      })
      expect(emptyBatch.status).toBe(200)
      expect((emptyBatch.payload as { previews: Record<string, unknown> }).previews).toEqual({})

      const missingTask = await dispatchLarkApiRequest(fakeCtx, manager, {
        method: 'GET',
        path: `/collab/tasks/${encodeURIComponent('oc_team:omt_nonexistent')}`,
        principalKind: 'owner',
        isCliAuthenticated: false,
      })
      expect(missingTask.status).toBe(404)

      // 4. Fail-closed auth: lark-viewer guest principal & non-admin CLI MUST receive 403 on ALL 3 endpoints!
      const endpoints = [
        { method: 'GET', path: '/collab/tasks' },
        { method: 'GET', path: `/collab/tasks/${encodeURIComponent(taskKey)}` },
        { method: 'POST', path: '/sessions/batch-preview', body: { sessionIds: ['sess-api-a'] } },
      ]
      for (const ep of endpoints) {
        const viewerRes = await dispatchLarkApiRequest(fakeCtx, manager, {
          ...ep,
          isCliAuthenticated: false,
          principalKind: LARK_VIEWER_PRINCIPAL_KIND,
        })
        expect(viewerRes.status, `${ep.method} ${ep.path} must deny lark-viewer`).toBe(403)

        const regularCliRes = await dispatchLarkApiRequest(fakeCtx, manager, {
          ...ep,
          isCliAuthenticated: true,
          principalKind: 'cli',
        })
        expect(regularCliRes.status, `${ep.method} ${ep.path} must deny regular CLI`).toBe(403)
      }

      // 5. Real HTTP handler check with lark-viewer principal admitted by connection.admit -> MUST return 403
      const viewerConnection: ConnectionAdmitter = {
        admit: () => ({
          peer: {
            principal: {
              kind: LARK_VIEWER_PRINCIPAL_KIND,
              id: 'viewer-1',
              sessionId: 'sess-api-a',
            },
          },
        }),
      }
      const viewerHttpHandler = createLarkHttpHandler(fakeCtx, viewerConnection, manager)
      for (const ep of endpoints) {
        const httpRes = await invokeHttp(viewerHttpHandler, {
          method: ep.method,
          url: `/api/workmate${ep.path}`,
          ...(ep.body
            ? {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(ep.body),
              }
            : {}),
        })
        expect(httpRes.status, `HTTP ${ep.method} ${ep.path} must return 403 for lark-viewer`).toBe(
          403,
        )
      }

      // 6. Real CLI end-to-end execution: `workmate session collab list` & `show`
      const cliConnection: ConnectionAdmitter = { admit: () => ({ rejection: 401 }) }
      const cliHandler = createLarkHttpHandler(fakeCtx, cliConnection, manager)
      const server = createServer((req, res) => {
        void cliHandler(req, res)
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const addr = server.address() as { port: number }
      try {
        const cliEnv: NodeJS.ProcessEnv = {
          ...process.env,
          WORKMATE_API_URL: `http://127.0.0.1:${addr.port}/api/workmate`,
          WORKMATE_CLI_TOKEN: cliAuth.token,
          WORKMATE_OPERATOR_TOKEN: operatorAuth.token,
          WORKMATE_DATA_DIR: dir,
          DSH_SESSION_ID: '',
          DSH_IN_AGENT_SESSION: '',
          ANTIGRAVITY_CONVERSATION_ID: '',
          CLAUDE_SESSION_ID: '',
          CODEX_THREAD_ID: '',
        }

        const listOut = await execFileAsync(
          process.execPath,
          [cliEntryPath, 'session', 'collab', 'list', '--window', '7d', '--status', 'all', '--limit', '10'],
          { env: cliEnv, encoding: 'utf8' },
        )
        const listJson = JSON.parse(listOut.stdout) as {
          ok: boolean
          total: number
          tasks: Array<{ taskKey: string; title: string }>
        }
        expect(listJson.ok).toBe(true)
        expect(listJson.total).toBe(1)
        expect(listJson.tasks[0]).toMatchObject({
          taskKey,
          title: '协作任务接口验收',
        })

        const showOut = await execFileAsync(
          process.execPath,
          [cliEntryPath, 'session', 'collab', 'show', taskKey],
          { env: cliEnv, encoding: 'utf8' },
        )
        const showJson = JSON.parse(showOut.stdout) as {
          ok: boolean
          task: {
            taskKey: string
            participants: Array<{ sessionId: string }>
            collabEvents: Array<{ id: string }>
          }
        }
        expect(showJson.ok).toBe(true)
        expect(showJson.task.taskKey).toBe(taskKey)
        expect(showJson.task.participants.map((p) => p.sessionId).sort()).toEqual([
          'sess-api-a',
          'sess-api-b',
        ])
        expect(showJson.task.collabEvents).toHaveLength(1)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    } finally {
      store.close()
    }
  })
})
