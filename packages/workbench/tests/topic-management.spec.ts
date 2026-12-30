import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import {
  FEISHU_CARD_FALLBACK_TEXT,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkHistoryMessage,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { deliverRecoveredCompletedTurn } from '../src/inbound/recovery-live-reattach.js'
import type { InboundPipelineHost } from '../src/inbound/turn-state-registry.js'
import { botRoutes } from '../src/routes/bots.js'
import type { LarkRouteContext } from '../src/routes/router.js'
import { topicRoutes } from '../src/routes/topics.js'
import type { TopicExecution } from '../src/topics/topic-execution.js'
import { SessionCoordinator } from '../src/session-coordinator.js'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { TopicRepo } from '../src/storage/topic-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicService, type TopicChangeEvent } from '../src/topics/topic-service.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const execFileAsync = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const cliEntryPath = resolve(here, '../../cli/bin/workmate.mjs')

const tempDirs: string[] = []

function createTempDir(prefix = 'workmate-topics-'): string {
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

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: 'bot_alpha',
    name: 'Alpha',
    larkAppId: 'cli_alpha',
    larkAppSecret: 'sec_alpha',
    defaultWorkingDir: '/Users/demo/project',
    ...overrides,
  })
}

function makeGroupMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot_alpha',
    larkAppId: 'cli_alpha',
    botOpenId: 'ou_alpha',
    messageId: 'om_root_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_alice',
    senderType: 'user',
    text: '帮我排查登录态超时问题',
    rawContent: '{"text":"帮我排查登录态超时问题"}',
    mentions: [],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

interface MockTransportTracker {
  readonly added: Array<{ messageId: string; emoji: string; reactionId: string }>
  readonly removed: Array<{ messageId: string; reactionId: string }>
  readonly transport: LarkBotTransport
}

function createMockTransport(
  botId: string,
  options: {
    readonly delayMs?: number
    readonly failAdd?: boolean
    readonly listMessages?: LarkHistoryMessage[]
  } = {},
): MockTransportTracker {
  const added: Array<{ messageId: string; emoji: string; reactionId: string }> = []
  const removed: Array<{ messageId: string; reactionId: string }> = []
  let seq = 0
  const transport = {
    addReaction: vi.fn(async (messageId: string, emoji: string) => {
      if (options.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs))
      }
      if (options.failAdd) {
        throw new Error('permission_denied')
      }
      seq += 1
      const reactionId = `rx_${botId}_${seq}`
      added.push({ messageId, emoji, reactionId })
      return reactionId
    }),
    removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
      if (options.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs))
      }
      removed.push({ messageId, reactionId })
    }),
    listMessages: vi.fn(async () => options.listMessages ?? []),
  } as unknown as LarkBotTransport
  return { added, removed, transport }
}

function createMockContext(options: {
  readonly liveSessionTitleRename?: ReturnType<typeof vi.fn>
  readonly llmStream?: ReturnType<typeof vi.fn>
} = {}): Context {
  const rename = options.liveSessionTitleRename ?? vi.fn()
  const liveSessions = new Map<string, { session: { id: string } }>([
    ['sess_1', { session: { id: 'sess_1' } }],
  ])
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    agents: {
      get: vi.fn((sid: string) => liveSessions.get(String(sid))),
    },
    get: vi.fn((serviceName: string) => {
      if (serviceName === 'sessionTitle') {
        return { rename }
      }
      return undefined
    }),
    ...(options.llmStream ? { llm: { stream: options.llmStream } } : {}),
  } as unknown as Context
}

describe('Migration 030 & TopicRepo', () => {
  it('upgrades a v29 SQLite database to v30 and creates chat_topics table + indexes', () => {
    const dir = createTempDir()
    const dbPath = join(dir, 'workmate.db')
    const v29 = new BridgeDatabase(dbPath, {
      migrations: ALL_MIGRATIONS.filter((m) => m.version <= 29),
    })
    expect(v29.getStats().schemaVersion).toBe(29)
    v29.close()

    const store = new LarkBridgeStore(dir)
    try {
      const stats = store.getStorageStats()
      expect(stats.schemaVersion).toBe(46)
      expect(stats.tableCounts.chat_topics).toBe(0)
      const indexes = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'chat_topics'")
        .all() as Array<{ name: string }>
      const indexNames = indexes.map((i) => i.name)
      expect(indexNames).toContain('idx_chat_topics_chat_status_updated')
      expect(indexNames).toContain('idx_chat_topics_thread')
      expect(indexNames).toContain('idx_chat_topics_session')
      expect(indexNames).toContain('idx_chat_topics_updated')
    } finally {
      store.close()
    }
  })

  it('retains a legacy closure across reopen and restart, scoped to the original group and topic row', () => {
    const path = join(createTempDir(), 'workmate.db')
    const legacy = new BridgeDatabase(path, { migrations: ALL_MIGRATIONS.filter(m => m.version <= 36) })
    const key = { chatId: 'oc_team', topicAnchor: 'om_root', ownerBotId: 'worker' }
    try {
      new TopicRepo(legacy).upsertTopic({ ...key, status: 'done', nowMs: 100 })
    } finally { legacy.close() }
    const upgraded = new BridgeDatabase(path)
    try {
      const repo = new TopicRepo(upgraded)
      const reopened = repo.updateStatus(key.chatId, key.topicAnchor, 'active')
      expect(reopened?.closedAtMs).toBeUndefined()
      expect(reopened?.lastClosedAtMs).toBe(100)
    } finally { upgraded.close() }
    const restarted = new BridgeDatabase(path)
    try {
      const repo = new TopicRepo(restarted)
      expect(repo.getTopic(key.chatId, key.topicAnchor)?.lastClosedAtMs).toBe(100)
      expect(repo.upsertTopic({ ...key, chatId: 'oc_other' })?.lastClosedAtMs).toBeUndefined()
      expect(repo.upsertTopic({ ...key, topicAnchor: 'om_other' })?.lastClosedAtMs).toBeUndefined()
      repo.updateStatus(key.chatId, key.topicAnchor, 'done', { closedAtMs: 200 })
      expect(repo.upsertTopic({ ...key, status: 'active' })?.lastClosedAtMs).toBe(200)
      restarted.prepare('DELETE FROM chat_topics WHERE chat_id = ? AND topic_anchor = ?')
        .run(key.chatId, key.topicAnchor)
      expect(repo.upsertTopic(key)?.lastClosedAtMs).toBeUndefined()
    } finally { restarted.close() }
  })

  it('resolves topics transparently by anchor/root/thread/session without duplicating rows, filters safely, and enforces bounds', () => {
    const dir = createTempDir()
    const db = new BridgeDatabase(join(dir, 'workmate.db'))
    try {
      const repo = new TopicRepo(db, 5, 90 * 24 * 60 * 60_000)
      const now = 1_700_000_000_000

      const created = repo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'om_root_1',
        rootMessageId: 'om_root_1',
        ownerBotId: 'bot_alpha',
        latestSessionId: 'sess_1',
        title: '登录态超时排查',
        titleSource: 'heuristic',
        creatorName: 'Alex_50%',
        incrementTurnCount: true,
        nowMs: now,
      })
      expect(created?.turnCount).toBe(1)

      // Follow-up arriving with threadId converges on the exact same row (no duplicate).
      const updated = repo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'omt_thread_1',
        rootMessageId: 'om_root_1',
        threadId: 'omt_thread_1',
        ownerBotId: 'bot_beta',
        latestSessionId: 'sess_1',
        incrementTurnCount: true,
        nowMs: now + 10_000,
      })
      expect(updated?.topicAnchor).toBe('om_root_1')
      expect(updated?.ownerBotId).toBe('bot_alpha')
      expect(updated?.threadId).toBe('omt_thread_1')
      expect(updated?.turnCount).toBe(2)

      expect(repo.resolveTopic('oc_team', { threadId: 'omt_thread_1' })?.topicAnchor).toBe('om_root_1')
      expect(repo.resolveTopic('oc_team', { sessionId: 'sess_1' })?.topicAnchor).toBe('om_root_1')
      expect(repo.countTopicsByChat('oc_team')).toEqual({ active: 1, waiting: 0, done: 0 })

      // Escapes LIKE wildcards (`%` and `_`) so literal search does not match unrelated rows.
      repo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'om_root_2',
        ownerBotId: 'bot_alpha',
        title: '数据库迁移',
        creatorName: 'Sam',
        status: 'waiting',
        nowMs: now + 20_000,
      })
      expect(repo.listTopicsByChat('oc_team', { query: '50%' })).toHaveLength(1)
      expect(repo.listTopicsByChat('oc_team', { status: 'waiting' })).toHaveLength(1)

      // Bounded trim keeps only the 5 most recently updated rows.
      for (let i = 3; i <= 8; i += 1) {
        repo.upsertTopic({
          chatId: 'oc_team',
          topicAnchor: `om_root_${i}`,
          ownerBotId: 'bot_alpha',
          title: `任务 ${i}`,
          nowMs: now + i * 10_000,
        })
      }
      const trimmed = repo.trimExcess(5)
      expect(trimmed).toBe(3)
      const remaining = repo.listTopicsByChat('oc_team', { limit: 20 })
      expect(remaining).toHaveLength(5)
      expect(remaining[0]?.topicAnchor).toBe('om_root_8')
      expect(remaining[4]?.topicAnchor).toBe('om_root_4')
    } finally {
      db.close()
    }
  })
})

function ownerFixture() {
  const store = new LarkBridgeStore(createTempDir())
  const first = makeBot()
  const next = makeBot({ id: 'bot_beta', name: 'Beta', larkAppId: 'cli_beta' })
  const old = createMockTransport(first.id)
  const current = createMockTransport(next.id)
  const transports = new Map([[first.id, old.transport], [next.id, current.transport]])
  for (const bot of [first, next]) {
    store.upsertBot(bot)
    store.upsertGroup(LarkGroupConfigSchema.parse({
      key: bot.id + ':oc_team', botId: bot.id, chatId: 'oc_team', enabled: true,
    }))
  }
  const create = () => new TopicService({ ctx: createMockContext(), store, getTransport: id => transports.get(id) })
  let topics = create()
  let source = 0
  const msg = (bot: LarkBotConfig) => makeGroupMsg({ botId: bot.id, messageId: 'om_input_' + ++source, rootId: 'om_root_1', threadId: 'omt_thread' })
  const route = botRoutes.find(r => r.method === 'DELETE' && r.pattern === '/bots/:botId')!
  return {
    store, first, next, old, current, transports,
    read: () => store.topicRepo.getTopic('oc_team', 'om_root_1')!,
    restart: () => { topics.dispose(); topics = create() },
    start: (bot: LarkBotConfig) => topics.beginExecution({ msg: msg(bot), startedAtMs: Date.now(), sessionMode: 'thread' })!,
    deliver: (bot: LarkBotConfig, messageId: string, execution?: TopicExecution) => topics.recordReplyDelivery({
      bot, msg: msg(bot), sent: { messageId, rootId: 'om_root_1' }, execution,
    }),
    remove: () => route.handler({
      manager: { store, topics, syncBot: async (id: string) => { transports.delete(id) } },
      params: { botId: first.id },
    } as unknown as LarkRouteContext),
    close: () => { topics.dispose(); store.close() },
  }
}

describe('TopicService lifecycle, precedence, multi-bot ownership & concurrency', () => {
  it('enforces scope isolation (excludes p2p, chat single-track, and per_message)', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })

    try {
      const p2pMsg = makeGroupMsg({ chatType: 'p2p', chatId: 'oc_p2p' })
      expect(
        service.resolveFooterTopicTitle({
          chatId: 'oc_p2p',
          chatType: 'p2p',
          sessionMode: 'chat',
          userText: '私聊问题',
        }),
      ).toBeUndefined()
      expect(
        await service.recordReplyDelivery({ bot, msg: p2pMsg, sessionMode: 'chat', sessionId: 's_p2p' }),
      ).toBeUndefined()

      expect(
        await service.recordReplyDelivery({
          bot,
          msg: makeGroupMsg(),
          sessionMode: 'chat',
          sessionId: 's_chat',
        }),
      ).toBeUndefined()

      expect(
        await service.recordReplyDelivery({
          bot,
          msg: makeGroupMsg(),
          sessionMode: 'per_message',
          sessionId: 's_pm',
        }),
      ).toBeUndefined()

      expect(store.topicRepo.countTopicsByChat('oc_team')).toEqual({ active: 0, waiting: 0, done: 0 })
      expect(mock.added).toHaveLength(0)
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('keeps a saved heuristic title on follow-up, including titles shortened by older versions', async () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = makeBot({ topicStatusReaction: false })
    store.upsertBot(bot)
    const service = new TopicService({ ctx: createMockContext(), store, getTransport: () => undefined })
    try {
      const title = '核对定时任务在高峰时段的重试记录和消息投递…'
      const msg = makeGroupMsg({
        messageId: 'om_followup',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        text: '顺便再检查另一批任务的通知状态',
      })
      store.topicRepo.upsertTopic({
        chatId: msg.chatId,
        topicAnchor: 'om_root_1',
        ownerBotId: bot.id,
        title,
        titleSource: 'heuristic',
        status: 'active',
      })
      expect(service.resolveFooterTopicTitle({ ...msg, sessionMode: 'thread', userText: msg.text })).toBe(title)
      const saved = await service.recordReplyDelivery({ bot, msg, sessionMode: 'thread' })
      expect(saved).toMatchObject({ title, titleSource: 'heuristic' })
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('enforces title precedence (heuristic < llm < manual), status transitions, reopen, and reaction serialization', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id, { delayMs: 5 })
    const titleRenameSpy = vi.fn()
    const service = new TopicService({
      ctx: createMockContext({ liveSessionTitleRename: titleRenameSpy }),
      store,
      getTransport: (id) => (id === bot.id ? mock.transport : undefined),
    })
    const events: TopicChangeEvent[] = []
    const unsub = service.onTopicChanged((e) => events.push(e))

    try {
      // 1. First reply delivery -> heuristic title + auto completion without closing the session
      const first = await service.recordReplyDelivery({
        bot,
        msg: makeGroupMsg(),
        sessionMode: 'thread',
        replyMode: 'new-topic',
        sessionId: 'sess_1',
        sent: { messageId: 'om_bot_1', rootId: 'om_root_1', threadId: 'omt_thread_1' },
        userText: '你好，帮我排查一下登录态超时问题',
        senderName: 'Alex',
      })
      expect(first?.title).toBe('登录态超时问题')
      expect(first?.titleSource).toBe('heuristic')
      expect(first?.status).toBe('done')
      expect(mock.added.map((a) => a.emoji)).toEqual(['DONE'])

      // 2. LLM title upgrades heuristic
      const modelTitle = '登录'.repeat(19) + '故障'
      const afterLlm = service.syncGeneratedTitle('sess_1', modelTitle)
      expect(afterLlm?.title).toBe(modelTitle)
      expect(afterLlm?.titleSource).toBe('llm')

      // 3. Manual /title overrides LLM and syncs DSH sessionTitle
      const manualTitle = '排查'.repeat(19) + '中…'
      const renamed = service.renameTopic({
        chatId: 'oc_team',
        botId: bot.id,
        rawTitle: '排查'.repeat(19) + '中断原因',
        threadId: 'omt_thread_1',
        sessionId: 'sess_1',
      })
      expect(renamed.ok).toBe(true)
      expect(titleRenameSpy).toHaveBeenCalledWith({ id: 'sess_1' }, manualTitle)

      // 4. Subsequent LLM event cannot overwrite manual title
      const afterLateLlm = service.syncGeneratedTitle('sess_1', '另一个自动标题')
      expect(afterLateLlm?.title).toBe(manualTitle)
      expect(afterLateLlm?.titleSource).toBe('manual')

      // 5. Approval/ask-user -> waiting (OneSecond), concurrent settle -> active (OnIt)
      service.beginExecution({ msg: makeGroupMsg({ messageId: 'om_followup', rootId: 'om_root_1' }), startedAtMs: Date.now(), sessionMode: 'thread' })
      const approval = { interactionId: 'approval', sessionId: 'sess_1', chatId: 'oc_team', chatType: 'group' }
      await service.markWaitingBySession({ ...approval, reason: 'approval' })
      await service.markWaitingBySession({
        interactionId: 'question',
        sessionId: 'sess_1',
        chatId: 'oc_team',
        chatType: 'group',
        reason: 'ask_user',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('waiting')
      expect(mock.added[mock.added.length - 1]?.emoji).toBe('OneSecond')
      expect(mock.removed).toHaveLength(1)

      // Still pending -> settling one interaction keeps waiting
      await service.markActiveAfterInteractionBySession(approval)
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('waiting')

      // All settled -> transitions back to active
      await service.markActiveAfterInteractionBySession({
        interactionId: 'question',
        sessionId: 'sess_1',
        chatId: 'oc_team',
        chatType: 'group',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('active')
      expect(mock.added[mock.added.length - 1]?.emoji).toBe('OnIt')

      // 6. Concurrent reaction switches serialize cleanly and settle on DONE
      const p1 = service.markWaitingBySession({
        interactionId: 'late',
        sessionId: 'sess_1',
        chatId: 'oc_team',
        chatType: 'group',
        reason: 'ask_user',
      })
      const p2 = service.markDone({
        chatId: 'oc_team',
        botId: bot.id,
        threadId: 'omt_thread_1',
        reason: 'command_done',
      })
      await Promise.all([p1, p2])
      const doneRec = store.topicRepo.getTopic('oc_team', 'om_root_1')
      expect(doneRec?.status).toBe('done')
      expect(doneRec?.closedAtMs).toBeGreaterThan(0)
      expect(doneRec?.statusReactionEmoji).toBe('DONE')

      await service.markActiveAfterInteractionBySession({ ...approval, interactionId: 'late' })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('done')

      // 7. Human follow-up automatically re-opens done topic -> active + OnIt
      const execution = service.beginExecution({
        startedAtMs: Date.now(),
        msg: makeGroupMsg({
          messageId: 'om_followup_1',
          createTimeMs: Date.now() + 1,
          rootId: 'om_root_1',
          threadId: 'omt_thread_1',
          text: '顺便再看下另一个用例',
        }),
        sessionMode: 'thread',
      })
      await vi.waitFor(() => expect(mock.added.at(-1)?.emoji).toBe('OnIt'))
      const reopened = store.topicRepo.getTopic('oc_team', 'om_root_1')
      expect(reopened?.status).toBe('active')
      expect(reopened?.closedAtMs).toBeUndefined()
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.statusReactionEmoji).toBe('OnIt')

      await execution?.finish()
      expect(events.some((e) => e.kind === 'created')).toBe(true)
      expect(events.some((e) => e.kind === 'title_changed')).toBe(true)
      expect(events.some((e) => e.kind === 'status_changed')).toBe(true)
    } finally {
      unsub()
      service.dispose()
      store.close()
    }
  })

  it('assigns owner_bot_id to the collab team coordinator so non-owner bots never duplicate reactions', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const coordBot = makeBot({ id: 'bot_lead', name: 'Leader', larkAppId: 'cli_lead' })
    const workerBot = makeBot({ id: 'bot_worker', name: 'Worker', larkAppId: 'cli_worker' })
    store.upsertBot(coordBot)
    store.upsertBot(workerBot)
    store.collabTeamRepo.upsertTeam({
      id: 'team_dev',
      name: 'Dev Team',
      coordinatorMemberId: 'm_lead',
      members: [
        { memberId: 'm_lead', botId: coordBot.id, roleName: 'Leader' },
        { memberId: 'm_worker', botId: workerBot.id, roleName: 'Worker' },
      ],
    })
    store.collabTeamRepo.upsertBinding({
      chatId: 'oc_team',
      teamId: 'team_dev',
      enabled: true,
    })

    const leadMock = createMockTransport(coordBot.id)
    const workerMock = createMockTransport(workerBot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: (id) =>
        id === coordBot.id ? leadMock.transport : id === workerBot.id ? workerMock.transport : undefined,
    })

    try {
      // Worker replies first in the team-managed chat
      const topic = await service.recordReplyDelivery({
        bot: workerBot,
        msg: makeGroupMsg({ botId: workerBot.id, larkAppId: workerBot.larkAppId }),
        sessionMode: 'thread',
        replyMode: 'new-topic',
        sessionId: 'sess_worker',
        sent: { messageId: 'om_w1', rootId: 'om_root_1', threadId: 'omt_team_1' },
        userText: '实现话题管理模块',
      })
      expect(topic?.ownerBotId).toBe(coordBot.id)
      expect(leadMock.added).toHaveLength(1)
      expect(leadMock.added[0]?.emoji).toBe('DONE')
      expect(workerMock.added).toHaveLength(0)

      // Explicit closure reuses the existing DONE without another API call.
      await service.markDone({
        chatId: 'oc_team',
        botId: workerBot.id,
        threadId: 'omt_team_1',
      })
      expect(workerMock.added).toHaveLength(0)
      expect(leadMock.removed).toHaveLength(0)
      expect(leadMock.added.map((a) => a.emoji)).toEqual(['DONE'])
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('adopts initial turn OnIt reaction to avoid duplicate API calls and protects it from cleanup removal', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })

    try {
      const execution = service.beginExecution({
        msg: makeGroupMsg(), sessionMode: 'thread', startedAtMs: Date.now(),
      })!
      const saved = await service.recordReplyDelivery({
        bot,
        msg: makeGroupMsg({ messageId: 'om_root_1' }),
        sessionMode: 'thread',
        replyMode: 'new-topic',
        sessionId: 'sess_adopt',
        sent: { messageId: 'om_reply_1', rootId: 'om_root_1', threadId: 'omt_adopt_1' },
        userText: '核对部署配置',
        adoptedReaction: {
          botId: bot.id,
          messageId: 'om_root_1',
          reactionId: 'rx_initial_1',
          emojiType: 'OnIt',
        },
      })
      expect(saved?.statusReactionId).toBe('rx_initial_1')
      expect(mock.added).toHaveLength(0)
      expect(service.isManagedStatusReaction(bot.id, 'om_root_1', 'rx_initial_1')).toBe(true)
      expect(service.isManagedStatusReaction(bot.id, 'om_root_1', 'rx_other')).toBe(false)
      execution.outcome = 'delivered'
      await execution.finish()
      await execution.finish()
      expect(mock.removed).toEqual([{ messageId: 'om_root_1', reactionId: 'rx_initial_1' }])
      expect(mock.added.map((r) => r.emoji)).toEqual(['DONE'])
      expect(service.isManagedStatusReaction(bot.id, 'om_root_1', 'rx_initial_1')).toBe(false)
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('orders overlapping results by admission, preserves other pending sessions and rejects stale receipts', async () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(), store, getTransport: () => mock.transport,
    })
    let msg = makeGroupMsg({ rootId: 'om_root_1', threadId: 'omt_thread_1', messageId: 'om_next' })
    const scope = { chatId: msg.chatId, rootMessageId: msg.rootId!, botId: bot.id }
    const read = () => store.topicRepo.getTopic(msg.chatId, msg.rootId!)
    const start = (startedAtMs: number) => service.beginExecution({ msg, startedAtMs, sessionMode: 'thread' })!
    const deliver = (messageId: string, execution?: ReturnType<typeof start>) => service.recordReplyDelivery({
      bot, msg, sessionId: 'sess_worker', sent: { messageId, rootId: msg.rootId }, execution,
    })
    try {
      await deliver('om_first_receipt')
      await deliver('om_first_receipt')
      expect(read()?.turnCount).toBe(1)
      msg = { ...msg, messageId: 'om_concurrent' }
      const older = start(1)
      const newer = start(2)
      await vi.waitFor(() => expect(read()?.statusReactionEmoji).toBe('OnIt'))
      await newer.finish() // newer request failed before the old reply arrived
      expect(read()?.statusReactionEmoji).toBe('OnIt')
      await deliver('om_delayed', older)
      older.outcome = 'delivered'
      await older.finish()
      expect(read()?.statusReactionId).toBeUndefined()

      const slow = start(3)
      const fast = start(4)
      await deliver('om_new', fast)
      fast.outcome = 'delivered'
      await fast.finish()
      await vi.waitFor(() => expect(read()?.statusReactionEmoji).toBe('OnIt'))
      await slow.finish()
      expect(read()?.statusReactionEmoji).toBe('DONE')
      msg = { ...msg, messageId: 'om_next_round' }
      const active = start(5)
      const interaction = { interactionId: 'approval', sessionId: 'sess_lead', chatId: msg.chatId, chatType: 'group', replyToMessageId: msg.rootId }
      await service.markWaitingBySession({ ...interaction, reason: 'approval' })
      await deliver('om_worker', active)
      active.outcome = 'delivered'
      await active.finish()
      await service.markActiveAfterInteractionBySession({ ...interaction, sessionId: 'sess_worker' })
      await service.reopenTopic(scope)
      expect(read()).toMatchObject({ status: 'waiting', statusReactionEmoji: 'OneSecond' })
      const resumed = start(6)
      await service.markActiveAfterInteractionBySession(interaction)
      await vi.waitFor(() => expect(read()?.statusReactionEmoji).toBe('OnIt'))
      await service.markDone(scope)
      const closedAtMs = read()?.closedAtMs
      await deliver('om_after_close', resumed)
      expect(read()).toMatchObject({ status: 'done', statusReactionEmoji: 'DONE', closedAtMs })
      const route = topicRoutes.find(r => r.pattern === '/topics/status')!
      const reopen = () => route.handler({
        manager: { store, topics: service },
        request: { body: { chatId: msg.chatId, topicAnchor: msg.rootId, status: 'active' } },
      } as unknown as LarkRouteContext)
      expect((await reopen()).status).toBe(200)
      expect((await reopen()).status).toBe(200)
      await deliver('om_after_reopen', resumed)
      resumed.outcome = 'delivered'
      await resumed.finish()
      expect(read()?.status).toBe('active')
      expect(read()?.statusReactionId).toBeUndefined()
      expect(read()?.closedAtMs).toBeUndefined()
      msg = { ...msg, messageId: 'om_reopened', createTimeMs: closedAtMs! + 1 }
      const next = start(7)
      await vi.waitFor(() => expect(read()?.statusReactionEmoji).toBe('OnIt'))
      await deliver('om_reopened_receipt', next)
      next.outcome = 'delivered'
      await next.finish()
      expect(read()).toMatchObject({ status: 'done', statusReactionEmoji: 'DONE', latestSessionId: 'sess_worker' })
    } finally {
      service.dispose()
      store.close()
    }
  })

  it.each(['handoff', 'restart', 'completed'])('deletes the old owner without leaving its reaction (%s)', async mode => {
    const f = ownerFixture()
    try {
      await f.deliver(f.first, 'om_prior')
      if (mode !== 'completed') {
        const handoff = f.start(f.first)
        handoff.outcome = 'handoff'
        await handoff.finish()
      }
      const before = f.read()
      expect(before.statusReactionEmoji).toBe(mode === 'completed' ? 'DONE' : 'OnIt')
      expect((await f.remove()).status).toBe(200)
      expect(f.old.removed.at(-1)).toEqual({ messageId: 'om_root_1', reactionId: before.statusReactionId })
      expect(f.read().ownerBotId).toBe(f.next.id)
      if (mode === 'restart') f.restart()
      const execution = f.start(f.next)
      await vi.waitFor(() => expect(f.read().statusReactionEmoji).toBe('OnIt'))
      expect(f.read().statusReactionBotId).toBe(f.next.id)
      await f.deliver(f.next, 'om_new', execution)
      execution.outcome = 'delivered'
      await execution.finish()
      expect(f.read()).toMatchObject({ status: 'done', statusReactionEmoji: 'DONE', statusReactionBotId: f.next.id })
      expect(f.current.removed).toEqual([{ messageId: 'om_root_1', reactionId: f.current.added[0]!.reactionId }])
    } finally { f.close() }
  })

  it('retains the previous credentials and exact reaction on an unknown deletion result until retry', async () => {
    const f = ownerFixture()
    try {
      await f.deliver(f.first, 'om_prior')
      const oldId = f.read().statusReactionId
      f.transports.delete(f.first.id)
      expect((await f.remove()).status).toBe(409)
      f.transports.set(f.first.id, f.old.transport)
      vi.mocked(f.old.transport.removeReaction).mockRejectedValueOnce(new Error('timeout'))
      expect((await f.remove()).status).toBe(409)
      expect(f.store.getBot(f.first.id)).toBeDefined()
      expect(f.read()).toMatchObject({ statusReactionBotId: f.first.id, statusReactionId: oldId })
      expect(f.current.removed).toEqual([])
      expect(f.current.added).toEqual([])
      expect((await f.remove()).status).toBe(200)
      expect(f.old.removed).toEqual([{ messageId: 'om_root_1', reactionId: oldId }])
      expect(f.read().statusReactionId).toBeUndefined()
    } finally { f.close() }
  })

  it('drains an in-flight add before removal and routes concurrent delivery through the successor', async () => {
    const f = ownerFixture()
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<string>()
    vi.mocked(f.old.transport.addReaction).mockImplementationOnce(() => { started.resolve(); return resume.promise })
    try {
      const add = f.deliver(f.first, 'om_prior')
      await started.promise
      const deletion = f.remove()
      const delivery = f.deliver(f.next, 'om_new')
      resume.resolve('rx_delayed')
      const [, result] = await Promise.all([add, deletion, delivery])
      expect(result.status).toBe(200)
      expect(f.old.removed).toEqual([{ messageId: 'om_root_1', reactionId: 'rx_delayed' }])
      expect(f.current.removed).toEqual([])
      expect(f.current.added.map(r => r.emoji)).toEqual(['DONE'])
      expect(f.read()).toMatchObject({ turnCount: 2, statusReactionBotId: f.next.id, statusReactionEmoji: 'DONE' })
    } finally { f.close() }
  })

  it('does not add a second status if removal fails, and retries with the same owner and reaction ID', async () => {
    const store = new LarkBridgeStore(createTempDir())
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({ ctx: createMockContext(), store, getTransport: () => mock.transport })
    try {
      const topic = await service.recordReplyDelivery({
        bot, msg: makeGroupMsg(), sessionMode: 'thread', sent: { messageId: 'om_ack' },
      })
      store.topicRepo.updateStatus(topic!.chatId, topic!.topicAnchor, 'active', { reason: 'manual_reopen' })
      vi.mocked(mock.transport.removeReaction).mockRejectedValueOnce(new Error('timeout'))
      await service.syncStatusReaction(topic!)
      expect(mock.added.map((r) => r.emoji)).toEqual(['DONE'])
      await service.syncStatusReaction(topic!)
      expect(mock.removed).toEqual([{ messageId: 'om_root_1', reactionId: topic!.statusReactionId }])
      expect(mock.added.map((r) => r.emoji)).toEqual(['DONE', 'OnIt'])
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('respects group topicStatusReaction=off override and degrades gracefully on reaction API failures', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ topicStatusReaction: true })
    store.upsertBot(bot)
    store.upsertGroup(
      LarkGroupConfigSchema.parse({
        key: `${bot.id}:oc_muted`,
        botId: bot.id,
        chatId: 'oc_muted',
        topicStatusReaction: 'off',
      }),
    )
    const mock = createMockTransport(bot.id, { failAdd: true })
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })

    try {
      await service.recordReplyDelivery({
        bot,
        msg: makeGroupMsg({ chatId: 'oc_muted', messageId: 'om_muted_1' }),
        sessionMode: 'thread',
        sessionId: 'sess_muted',
        sent: { messageId: 'om_r', rootId: 'om_muted_1', threadId: 'omt_m1' },
        userText: '关闭状态表情测试',
      })
      expect(mock.transport.addReaction).not.toHaveBeenCalled()

      // Enabled chat with failing Feishu reaction API degrades gracefully without throwing
      const okRec = await service.recordReplyDelivery({
        bot,
        msg: makeGroupMsg({ chatId: 'oc_team', messageId: 'om_fail_1' }),
        sessionMode: 'thread',
        sessionId: 'sess_fail',
        sent: { messageId: 'om_r2', rootId: 'om_fail_1', threadId: 'omt_f1' },
        userText: '权限降级测试',
      })
      expect(okRec?.title).toBe('权限降级测试')
      expect(mock.transport.addReaction).toHaveBeenCalledTimes(1)
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('never marks a topic DONE during idle timeout archival (sweepIdleBindings)', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ idleCloseMinutes: 10 })
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })
    const coordinator = new SessionCoordinator({
      ctx: createMockContext(),
      dataDir: dir,
      store,
      runtimes: {} as unknown as RuntimeCatalog,
      workspaces: { archiveSession: vi.fn(async () => true) } as unknown as WorkspaceGrouping,
      instrumentAgent: vi.fn(),
      disposeReminderHandle: vi.fn(async () => {}),
    })

    try {
      const oldMs = Date.now() - 2 * 60 * 60_000
      store.upsertBinding({
        routeKey: `${bot.larkAppId}:oc_team:om_root_idle`,
        botId: bot.id,
        larkAppId: bot.larkAppId,
        chatId: 'oc_team',
        chatType: 'group',
        workspaceName: 'demo',
        sessionId: 'sess_idle',
        agentPreset: 'codex',
        workingDir: '/Users/demo/project',
        trigger: 'mention',
        idleCloseMs: 10 * 60_000,
        createdAtMs: oldMs,
        lastActivityMs: oldMs,
      })
      store.topicRepo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'om_root_idle',
        rootMessageId: 'om_root_idle',
        ownerBotId: bot.id,
        latestSessionId: 'sess_idle',
        title: '隔夜未完成任务',
        status: 'active',
        nowMs: oldMs,
      })

      const swept = await coordinator.sweepIdleBindings(Date.now())
      expect(swept).toBe(1)
      expect(store.topicRepo.getTopic('oc_team', 'om_root_idle')?.status).toBe('active')
      expect(mock.added).toHaveLength(0)
    } finally {
      service.dispose()
      store.close()
    }
  })
})

describe('topic slash commands (/title, /tasks, /topics, /summary, /done, /close, /new, /help)', () => {
  it('handles /title, /tasks, /done, /close vs /new, and /summary (with Feishu fallback + deterministic extraction)', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })

    const unbindRoute = vi.fn(async (routeKey: string) => {
      const removed = store.deleteBinding(routeKey)
      return Boolean(removed)
    })
    const host: SlashCommandHost = {
      ctx: createMockContext(),
      store,
      runtimes: {} as unknown as RuntimeCatalog,
      topics: service,
      unbindRoute,
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
      listThreadMessages: vi.fn(async () => [
        {
          messageId: 'om_root_1',
          senderType: 'user' as const,
          senderName: 'Alex',
          msgType: 'text',
          text: '帮我排查接口延迟飙升的问题',
          createTimeMs: 1_700_000_000_000,
          resources: [],
        },
        {
          messageId: 'om_bot_1',
          senderType: 'bot' as const,
          senderName: 'Alpha',
          msgType: 'text',
          text: '已定位到慢查询缺少索引，建议补充联合索引后回归压测。',
          createTimeMs: 1_700_000_010_000,
          resources: [],
        },
      ]),
      runTurn: vi.fn(async () => ''),
    }

    try {
      const routeKey = `${bot.larkAppId}:oc_team:om_root_1`
      store.upsertBinding({
        routeKey,
        botId: bot.id,
        larkAppId: bot.larkAppId,
        chatId: 'oc_team',
        chatType: 'group',
        workspaceName: 'demo',
        sessionId: 'sess_1',
        agentPreset: 'codex',
        workingDir: '/Users/demo/project',
        trigger: 'mention',
        createdAtMs: Date.now(),
        lastActivityMs: Date.now(),
      })
      await service.recordReplyDelivery({
        bot,
        msg: makeGroupMsg({ messageId: 'om_root_1' }),
        sessionMode: 'thread',
        replyMode: 'new-topic',
        routeKey,
        sessionId: 'sess_1',
        sent: { messageId: 'om_bot_1', rootId: 'om_root_1', threadId: 'omt_thread_1' },
        userText: '帮我排查接口延迟飙升的问题',
        senderName: 'Alex',
      })

      // /title rename
      const replies: string[] = []
      const cards: Array<Record<string, unknown>> = []
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_1',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        command: { name: 'title', args: '接口延迟优化' },
        routeKey,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
        replyCard: async (c) => {
          cards.push(c)
        },
      })
      expect(replies[0]).toContain('📌 接口延迟优化')
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.title).toBe('接口延迟优化')

      // /summary -> deterministic 3-section recap persisted to chat_topics.summary_text
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_2',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        command: { name: 'summary', args: '' },
        routeKey,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
        replyCard: async (c) => {
          cards.push(c)
        },
      })
      expect(cards).toHaveLength(1)
      expect(JSON.stringify(cards[0])).toContain('原始目标')
      expect(JSON.stringify(cards[0])).toContain('接口延迟优化')
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.summaryText).toContain('联合索引')

      // /tasks (and alias /topics)
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_3',
        command: { name: 'topics', args: 'done' },
        routeKey: `${bot.larkAppId}:oc_team:om_cmd_3`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
        replyCard: async (c) => {
          cards.push(c)
        },
      })
      expect(cards).toHaveLength(2)
      expect(JSON.stringify(cards[1])).toContain('本群任务清单 · 已完成')
      expect(JSON.stringify(cards[1])).toContain('接口延迟优化')

      // /new archives the binding without changing the automatic completion
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_4',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        command: { name: 'new', args: '' },
        routeKey,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.statusReason).toBe('auto_done')

      // /done closes the topic while preserving the delivered reply's DONE
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_5',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        command: { name: 'done', args: '' },
        routeKey,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('done')
      expect(mock.added[mock.added.length - 1]?.emoji).toBe('DONE')
      expect(replies[replies.length - 1]).toContain('后续在此话题继续发言会自动重新开启')

      // Re-open then verify /close also marks topic DONE
      service.beginExecution({
        startedAtMs: Date.now(),
        msg: makeGroupMsg({
          messageId: 'om_reopen_1',
          createTimeMs: Date.now() + 1,
          rootId: 'om_root_1',
          threadId: 'omt_thread_1',
        }),
        sessionMode: 'thread',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('active')
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_6',
        rootId: 'om_root_1',
        threadId: 'omt_thread_1',
        command: { name: 'close', args: '' },
        routeKey,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('done')

      // /help distinguishes group vs p2p
      const helpReplies: string[] = []
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        command: { name: 'help', args: '' },
        routeKey,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          helpReplies.push(t)
        },
      })
      await handleSlashCommand(host, {
        bot,
        chatType: 'p2p',
        chatId: 'oc_p2p',
        command: { name: 'help', args: '' },
        routeKey: `${bot.larkAppId}:oc_p2p:p2p`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          helpReplies.push(t)
        },
      })
      expect(helpReplies[0]).toContain('/title')
      expect(helpReplies[0]).toContain('/tasks')
      expect(helpReplies[0]).toContain('/summary')
      expect(helpReplies[0]).toContain('/done')
      expect(helpReplies[1]).not.toContain('/done')
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('uses lightweight LLM summary when available and falls back cleanly on timeout/abort', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const llmStream = vi.fn(async function* () {
      yield {
        type: 'text-delta',
        text: '{"goal":"上线话题管理一期","progress":"已完成数据库迁移与命令开发 https://example.org/workmate-live#outputGrant","nextSteps":"执行 3981 E2E 实测"}',
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const ctx = createMockContext({ llmStream })
    const service = new TopicService({
      ctx,
      store,
      getTransport: () => mock.transport,
    })

    const host: SlashCommandHost = {
      ctx,
      store,
      runtimes: {
        resolveNativeLlmTarget: vi.fn(async () => ({ provider: 'demo', model: 'fast-model' })),
      } as unknown as RuntimeCatalog,
      topics: service,
      unbindRoute: vi.fn(async () => true),
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
      listThreadMessages: vi.fn(async () => [
        {
          messageId: 'om_1',
          senderType: 'user' as const,
          msgType: 'text',
          text: '推进飞书话题管理一期开发 https://example.org/workmate-live#inputGrant',
          createTimeMs: 1_700_000_000_000,
          resources: [],
        },
        {
          messageId: 'om_2',
          senderType: 'bot' as const,
          msgType: 'text',
          text: '已完成核心代码与测试',
          createTimeMs: 1_700_000_005_000,
          resources: [],
        },
      ]),
      runTurn: vi.fn(async () => ''),
    }

    try {
      const cards: Array<Record<string, unknown>> = []
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_llm',
        rootId: 'om_1',
        threadId: 'omt_llm_1',
        command: { name: 'summary', args: '' },
        routeKey: `${bot.larkAppId}:oc_team:om_1`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async () => {},
        replyCard: async (c) => {
          cards.push(c)
        },
      })
      expect(llmStream).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(llmStream.mock.calls)).not.toContain('inputGrant')
      expect(JSON.stringify(cards[0])).not.toContain('outputGrant')
      expect(JSON.stringify(cards[0])).toContain('上线话题管理一期')
      expect(JSON.stringify(cards[0])).toContain('执行 3981 E2E 实测')
      expect(JSON.stringify(cards[0])).not.toContain('快速抽取')
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('supports CLI boolean topic flags in both trailing and leading argument orders (--dry-run)', async () => {
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/workmate/bots/bot_alpha') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            bot: {
              id: 'bot_alpha',
              name: 'Alpha Bot',
              larkAppId: 'cli_alpha',
              defaultWorkingDir: '/tmp',
              enabled: true,
            },
          }),
        )
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'not_found' }))
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    const apiBaseUrl = `http://127.0.0.1:${addr.port}/api/workmate`

    try {
      const env = loopbackCliEnv({
        WORKMATE_DATA_DIR: createTempDir(),
        WORKMATE_API_URL: apiBaseUrl,
        WORKMATE_CLI_TOKEN: 'test-cli-token',
        WORKMATE_OPERATOR_TOKEN: 'test-op-token',
      })
      const runDry = async (args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, [cliEntryPath, ...args], { env })
        return JSON.parse(stdout) as {
          readonly ok: boolean
          readonly dryRun: boolean
          readonly botId: string
          readonly payload: Record<string, unknown>
        }
      }

      const trailingOff = await runDry([
        'bot',
        'update',
        'bot_alpha',
        '--no-footer-topic-title',
        '--no-topic-status-reaction',
        '--dry-run',
      ])
      expect(trailingOff.ok).toBe(true)
      expect(trailingOff.dryRun).toBe(true)
      expect(trailingOff.botId).toBe('bot_alpha')
      expect(trailingOff.payload.replyFooterTopicTitle).toBe(false)
      expect(trailingOff.payload.topicStatusReaction).toBe(false)

      const leadingOff = await runDry([
        'bot',
        'update',
        '--no-footer-topic-title',
        '--no-topic-status-reaction',
        'bot_alpha',
        '--dry-run',
      ])
      expect(leadingOff.botId).toBe('bot_alpha')
      expect(leadingOff.payload.replyFooterTopicTitle).toBe(false)
      expect(leadingOff.payload.topicStatusReaction).toBe(false)

      const mixedOrderOn = await runDry([
        'bot',
        'update',
        '--footer-topic-title',
        'bot_alpha',
        '--topic-status-reaction',
        '--dry-run',
      ])
      expect(mixedOrderOn.botId).toBe('bot_alpha')
      expect(mixedOrderOn.payload.replyFooterTopicTitle).toBe(true)
      expect(mixedOrderOn.payload.topicStatusReaction).toBe(true)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })

  it('handles Turn 1 waiting state (claims in-flight OnIt before OneSecond, scopes out per_message/chat, anchors settle by replyToMessageId)', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ receivedReactionEmoji: 'OnIt', groupSessionMode: 'thread' })
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)

    let inFlightReactionRemoved = false
    const executingTurns = new Map<
      string,
      {
        readonly botId: string
        readonly chatId: string
        readonly chatType: 'group'
        readonly routeKey: string
        readonly sessionMode: 'thread' | 'per_message' | 'chat'
        readonly replyMode: 'new-topic' | 'reply' | 'chat'
        readonly messageId: string
        readonly replyToMessageId: string
        readonly senderType: 'user'
        readonly senderOpenId: string
        readonly senderName: string
      }
    >([
      [
        'sess_turn1',
        {
          botId: bot.id,
          chatId: 'oc_team',
          chatType: 'group',
          routeKey: `${bot.larkAppId}:oc_team:om_turn1_root`,
          sessionMode: 'thread',
          replyMode: 'new-topic',
          messageId: 'om_turn1_root',
          replyToMessageId: 'om_turn1_root',
          senderType: 'user',
          senderOpenId: 'ou_alice',
          senderName: 'Alex',
        },
      ],
      [
        'sess_per_msg',
        {
          botId: bot.id,
          chatId: 'oc_team',
          chatType: 'group',
          routeKey: `${bot.larkAppId}:oc_team:msg:om_pm_1`,
          sessionMode: 'per_message',
          replyMode: 'reply',
          messageId: 'om_pm_1',
          replyToMessageId: 'om_pm_1',
          senderType: 'user',
          senderOpenId: 'ou_alice',
          senderName: 'Alex',
        },
      ],
    ])

    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: (id) => (id === bot.id ? mock.transport : undefined),
      getExecutingTurnContext: (sid) => executingTurns.get(sid),
      claimActiveTurnReaction: (req) => {
        if (
          req.sessionId === 'sess_turn1' &&
          req.botId === bot.id &&
          req.messageId === 'om_turn1_root' &&
          !inFlightReactionRemoved
        ) {
          inFlightReactionRemoved = true
          return { reactionId: 'rx_inflight_onit' }
        }
        return undefined
      },
    })

    try {
      // Non-eligible per_message session must NOT create a chat_topics row or add reactions
      const skipped = await service.markWaitingBySession({
        interactionId: 'skip',
        sessionId: 'sess_per_msg',
        botId: bot.id,
        chatId: 'oc_team',
        chatType: 'group',
        replyToMessageId: 'om_pm_1',
        reason: 'ask_user',
      })
      expect(skipped).toBeUndefined()
      expect(store.topicRepo.getTopic('oc_team', 'om_pm_1')).toBeUndefined()
      expect(mock.added).toHaveLength(0)

      // Turn 1 eligible thread session: creates waiting row, removes claimed OnIt, adds OneSecond
      const turn = service.beginExecution({
        msg: makeGroupMsg({ messageId: 'om_turn1_root' }), startedAtMs: Date.now(), sessionMode: 'thread',
      })
      const waiting = await service.markWaitingBySession({
        interactionId: 'turn1',
        sessionId: 'sess_turn1',
        botId: bot.id,
        chatId: 'oc_team',
        chatType: 'group',
        replyToMessageId: 'om_turn1_root',
        reason: 'ask_user',
      })
      expect(inFlightReactionRemoved).toBe(true)
      expect(waiting?.status).toBe('waiting')
      expect(waiting?.turnCount).toBe(0)
      expect(waiting?.title).toBe('排查登录态超时问题')
      expect(mock.removed).toEqual([{ messageId: 'om_turn1_root', reactionId: 'rx_inflight_onit' }])
      expect(mock.added.map((a) => a.emoji)).toEqual(['OneSecond'])

      // Seed a second waiting topic sharing the same sessionId to verify replyToMessageId anchoring
      store.topicRepo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'om_other_branch',
        rootMessageId: 'om_other_branch',
        ownerBotId: bot.id,
        latestSessionId: 'sess_turn1',
        title: '另一分支话题',
        status: 'waiting',
        nowMs: Date.now() + 5_000,
      })

      await service.markActiveAfterInteractionBySession({
        interactionId: 'turn1',
        sessionId: 'sess_turn1',
        chatId: 'oc_team',
        chatType: 'group',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_turn1_root')?.status).toBe('active')
      expect(store.topicRepo.getTopic('oc_team', 'om_turn1_root')?.statusReactionEmoji).toBe('OnIt')
      // The other branch topic must stay untouched
      expect(store.topicRepo.getTopic('oc_team', 'om_other_branch')?.status).toBe('waiting')

      // Turn 1 reply delivery populates heuristic title, increments turnCount to 1, and replaces OnIt exactly once
      const addedBeforeReply = mock.added.length
      const delivered = await service.recordReplyDelivery({
        bot,
        msg: makeGroupMsg({ messageId: 'om_turn1_root' }),
        sessionMode: 'thread',
        replyMode: 'new-topic',
        sessionId: 'sess_turn1',
        execution: turn,
        sent: { messageId: 'om_bot_r1', rootId: 'om_turn1_root', threadId: 'omt_turn1' },
        userText: '帮我排查一下首轮审批问题',
        senderName: 'Alex',
      })
      expect(delivered?.title).toBe('首轮审批问题')
      if (turn) turn.outcome = 'delivered'
      await turn?.finish()
      expect(delivered?.turnCount).toBe(1)
      expect(delivered?.threadId).toBe('omt_turn1')
      expect(mock.added.length).toBe(addedBeforeReply + 1)
      expect(mock.added.at(-1)?.emoji).toBe('DONE')
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('does not reopen a done topic on main-stream quote in new-topic mode and respects group sessionMode overrides in slash commands', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ groupReplyMode: 'new-topic', groupSessionMode: 'thread' })
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })

    try {
      store.topicRepo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: 'om_done_root',
        rootMessageId: 'om_done_root',
        threadId: 'omt_done_1',
        ownerBotId: bot.id,
        title: '已结单历史话题',
        status: 'done',
        nowMs: Date.now() - 60_000,
      })

      // Main-stream quote (`!threadId && rootId`) under `replyMode: 'new-topic'` spawns an independent topic,
      // so it must NOT reopen the quoted done topic.
      service.beginExecution({
        startedAtMs: Date.now(),
        msg: makeGroupMsg({
          messageId: 'om_new_quote_msg',
          rootId: 'om_done_root',
          text: '顺便引用之前结论提个新需求',
        }),
        sessionMode: 'thread',
        replyMode: 'new-topic',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_done_root')?.status).toBe('done')
      expect(mock.added).toHaveLength(0)

      // Group override `sessionMode: 'per_message'` rejects /title and /done cleanly
      const perMessageGroup = LarkGroupConfigSchema.parse({
        key: `${bot.id}:oc_pm_group`,
        botId: bot.id,
        chatId: 'oc_pm_group',
        sessionMode: 'per_message',
      })
      store.upsertGroup(perMessageGroup)

      const host: SlashCommandHost = {
        ctx: createMockContext(),
        store,
        runtimes: {} as unknown as RuntimeCatalog,
        topics: service,
        unbindRoute: vi.fn(async () => false),
        sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
        runTurn: vi.fn(async () => ''),
      }
      const replies: string[] = []
      await handleSlashCommand(host, {
        bot,
        group: perMessageGroup,
        chatType: 'group',
        chatId: 'oc_pm_group',
        messageId: 'om_pm_cmd',
        rootId: 'om_pm_root',
        threadId: 'omt_pm_1',
        command: { name: 'title', args: '不应创建标题' },
        routeKey: `${bot.larkAppId}:oc_pm_group:om_pm_root`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(replies[0]).toContain('请在具体群聊话题内使用 `/title')
      expect(store.topicRepo.countTopicsByChat('oc_pm_group')).toEqual({
        active: 0,
        waiting: 0,
        done: 0,
      })

      // Main-stream quote under `new-topic` mode sending /done must not close quoted topic or create a fake row
      const quoteCmdReplies: string[] = []
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_quote_done_cmd',
        rootId: 'om_done_root',
        command: { name: 'done', args: '' },
        routeKey: `${bot.larkAppId}:oc_team:om_quote_done_cmd`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async (t) => {
          quoteCmdReplies.push(t)
        },
      })
      expect(quoteCmdReplies[0]).toContain('请在具体群聊话题内使用 `/done`')
      expect(store.topicRepo.getTopic('oc_team', 'om_quote_done_cmd')).toBeUndefined()
    } finally {
      service.dispose()
      store.close()
    }
  })

  it.each(['initial', 'stale', 'fresh'])('delivers recovered text but only updates the live topic (%s)', async mode => {
    const dir = createTempDir()
    const key = { chatId: 'oc_team', topicAnchor: 'om_rec_root', rootMessageId: 'om_rec_root' }
    const cutoff = Date.now() - 20_000
    if (mode !== 'initial') {
      const previous = new LarkBridgeStore(dir)
      try {
        previous.topicRepo.upsertTopic({
          ...key, ownerBotId: 'bot_alpha', latestSessionId: 'current', title: '新会话', status: 'done', nowMs: cutoff,
        })
        previous.topicRepo.updateStatus(key.chatId, key.topicAnchor, 'active')
      } finally { previous.close() }
    }
    const store = new LarkBridgeStore(dir)
    const bot = makeBot({ receivedReactionEmoji: 'OnIt', useInteractiveCard: true })
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const sentReplies: Array<Record<string, unknown>> = []
    ;(mock.transport as unknown as Record<string, unknown>).sendReply = vi.fn(
      async (opts: Record<string, unknown>) => {
        sentReplies.push(opts)
        return { messageId: 'om_rec_reply_1', rootId: 'om_rec_root', threadId: 'omt_rec_1' }
      },
    )
    const ctx = createMockContext()
    const service = new TopicService({
      ctx,
      store,
      getTransport: () => mock.transport,
    })
    const host = {
      ctx,
      store,
      topics: service,
      sessionWebUrl: (sid: string) => `http://127.0.0.1:3980/#session=${sid}`,
      isDisposed: () => false,
    } as unknown as InboundPipelineHost
    const hydrator = new InboundPayloadHydrator(host)

    try {
      const before = store.topicRepo.getTopic(key.chatId, key.topicAnchor)
      await deliverRecoveredCompletedTurn(host, hydrator, {
        bot,
        transport: mock.transport,
        groupConfig: undefined,
        turn: {
          id: 'pt_root',
          botId: bot.id,
          chatId: 'oc_team',
          messageId: 'om_rec_root',
          routeKey: `${bot.larkAppId}:oc_team:om_rec_root`,
          replyMode: 'new-topic',
          trigger: 'mention',
          allowSilentEmptyReply: false,
          reactionId: 'rx_root_preserved',
          sessionId: 'sess_rec_1',
          startedAtMs: Date.now() - 10_000,
          status: 'interrupted',
          inboundMsg: makeGroupMsg({
            messageId: 'om_rec_root', text: '重启恢复话题测试',
            createTimeMs: mode === 'stale' ? cutoff - 1 : cutoff + 1,
          }),
        },
        peerTurns: [
          {
            id: 'pt_peer',
            botId: bot.id,
            chatId: 'oc_team',
            messageId: 'om_rec_followup',
            routeKey: `${bot.larkAppId}:oc_team:om_rec_root`,
            replyMode: 'new-topic',
            trigger: 'active-thread',
            allowSilentEmptyReply: false,
            reactionId: 'rx_followup_temp',
            sessionId: 'sess_rec_1',
            startedAtMs: Date.now() - 8_000,
            status: 'interrupted',
          },
        ],
        replyText: '重启后补发最终回复完成',
        silencedByTool: false,
      })

      expect(sentReplies).toHaveLength(1)
      const saved = store.topicRepo.getTopic('oc_team', 'om_rec_root')
      if (mode === 'stale') {
        expect(saved).toEqual(before)
        expect(mock.added).toEqual([])
        expect(mock.removed.map(r => r.reactionId).sort()).toEqual(['rx_followup_temp', 'rx_root_preserved'])
        return
      }
      expect(saved).toMatchObject({
        turnCount: 1, latestSessionId: 'sess_rec_1', status: 'done',
        statusReactionId: mock.added.at(-1)?.reactionId, statusReactionEmoji: 'DONE',
      })
      const resumed = mode === 'fresh'
      expect(mock.added.map(r => r.emoji)).toEqual(resumed ? ['OnIt', 'DONE'] : ['DONE'])
      const root = { messageId: 'om_rec_root', reactionId: 'rx_root_preserved' }
      const peer = { messageId: 'om_rec_followup', reactionId: 'rx_followup_temp' }
      expect(mock.removed).toEqual(resumed
        ? [root, peer, { messageId: 'om_rec_root', reactionId: mock.added[0]!.reactionId }]
        : [peer, root])
    } finally {
      service.dispose()
      store.close()
    }
  })

  it('pushes down exact filtered COUNT for /tasks keyword queries (>15 hits) and filters Feishu card fallback text in /summary', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id)
    const service = new TopicService({
      ctx: createMockContext(),
      store,
      getTransport: () => mock.transport,
    })

    const now = Date.now()
    for (let i = 1; i <= 18; i += 1) {
      store.topicRepo.upsertTopic({
        chatId: 'oc_team',
        topicAnchor: `om_alert_${i}`,
        rootMessageId: `om_alert_${i}`,
        ownerBotId: bot.id,
        title: `线上告警排查 #${i}`,
        status: i <= 10 ? 'active' : 'done',
        nowMs: now + i * 1_000,
      })
    }

    const host: SlashCommandHost = {
      ctx: createMockContext(),
      store,
      runtimes: {} as unknown as RuntimeCatalog,
      topics: service,
      unbindRoute: vi.fn(async () => false),
      sessionWebUrl: (sid) => `http://127.0.0.1:3980/#session=${sid}`,
      listThreadMessages: vi.fn(async () => [
        {
          messageId: 'om_card_1',
          senderType: 'user' as const,
          msgType: 'text',
          text: '核查告警阈值配置',
          createTimeMs: now,
          resources: [],
        },
        {
          messageId: 'om_card_2',
          senderType: 'bot' as const,
          msgType: 'interactive',
          text: FEISHU_CARD_FALLBACK_TEXT,
          createTimeMs: now + 1_000,
          resources: [],
        },
        {
          messageId: 'om_card_3',
          senderType: 'bot' as const,
          msgType: 'text',
          text: '已确认阈值偏低并调整为 500ms。',
          createTimeMs: now + 2_000,
          resources: [],
        },
      ]),
      runTurn: vi.fn(async () => ''),
    }

    try {
      expect(store.topicRepo.countTopicsByChatFiltered('oc_team', { query: '告警' })).toBe(18)

      const taskCards: Array<Record<string, unknown>> = []
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_tasks',
        command: { name: 'tasks', args: '告警' },
        routeKey: `${bot.larkAppId}:oc_team:om_cmd_tasks`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async () => {},
        replyCard: async (c) => {
          taskCards.push(c)
        },
      })
      const taskCardJson = JSON.stringify(taskCards[0])
      expect(taskCardJson).toContain('仅展示最近 15 条（共 18 条匹配）')

      const summaryCards: Array<Record<string, unknown>> = []
      await handleSlashCommand(host, {
        bot,
        chatType: 'group',
        chatId: 'oc_team',
        messageId: 'om_cmd_sum',
        rootId: 'om_alert_1',
        threadId: 'omt_alert_1',
        command: { name: 'summary', args: '' },
        routeKey: `${bot.larkAppId}:oc_team:om_alert_1`,
        workingDir: '/Users/demo/project',
        workspaceName: 'demo',
        reply: async () => {},
        replyCard: async (c) => {
          summaryCards.push(c)
        },
      })
      const summaryJson = JSON.stringify(summaryCards[0])
      expect(summaryJson).toContain('已确认阈值偏低并调整为 500ms')
      expect(summaryJson).not.toContain(FEISHU_CARD_FALLBACK_TEXT)
    } finally {
      service.dispose()
      store.close()
    }
  })
})

describe('topic status across executions and interactions', () => {
  function fixture() {
    const store = new LarkBridgeStore(createTempDir())
    const bot = store.upsertBot(makeBot({ topicStatusReaction: false }))
    const ctx = createMockContext()
    const topics = new TopicService({ ctx, store, getTransport: () => undefined })
    const msg = makeGroupMsg({ messageId: 'om_follow', rootId: 'om_root', threadId: 'omt_main' })
    const target = { chatId: msg.chatId, botId: bot.id, topicAnchor: msg.rootId! }
    store.topicRepo.upsertTopic({
      ...target, rootMessageId: msg.rootId, threadId: msg.threadId, latestSessionId: 'shared',
      ownerBotId: bot.id, title: '原话题', status: 'active',
    })
    const read = () => store.topicRepo.getTopic(msg.chatId, target.topicAnchor)!
    const begin = (changes: Partial<InboundLarkMessage>, recovery = false) => topics.beginExecution({
      msg: { ...msg, ...changes }, startedAtMs: Date.now(), sessionMode: 'thread', sessionId: 'shared', recovery,
    })!
    const origin = { ...target, sessionId: 'shared', chatType: 'group', replyToMessageId: msg.rootId }
    const dispose = () => { topics.dispose(); store.close() }
    return { bot, store, ctx, topics, msg, origin, begin, target, read, dispose }
  }

  it('rejects stale, equal, untrusted, automated and recovered turns even when their receipts arrive after reopening', async () => {
    const f = fixture()
    try {
      const closed = (await f.topics.markDone({ ...f.target, reason: 'board_done' }))!
      const now = closed.closedAtMs!
      const stale = [
        f.begin({ createTimeMs: now - 1 }), f.begin({ createTimeMs: now }),
        f.begin({ createTimeMs: NaN }), f.begin({ createTimeMs: now + 1, createTimeEstimated: true }),
        f.begin({ createTimeMs: now + 1, senderType: 'bot' }), f.begin({ createTimeMs: now + 1 }, true),
      ]
      expect(f.read()).toEqual(closed)
      const fresh = f.begin({ createTimeMs: now + 1 })
      for (const [i, execution] of stale.entries()) {
        await f.topics.recordReplyDelivery({
          bot: f.bot, msg: f.msg, sessionId: 'other', execution, sent: { messageId: 'om_old_' + i },
        })
        await execution.finish()
      }
      expect(f.read().status).toBe('active')
      await fresh.finish()
      expect(f.read()).toMatchObject({ status: 'unverified', turnCount: closed.turnCount, latestSessionId: 'shared' })
      expect(f.read().closedAtMs).toBeUndefined()
    } finally { f.dispose() }
  })

  it.each(['human', 'explicit'])('ignores late admission after %s reopen without blocking concurrent replies', async mode => {
    const f = fixture()
    try {
      const cutoff = (await f.topics.markDone(f.target))!.closedAtMs!
      if (mode === 'explicit') await f.topics.reopenTopic(f.target)
      const current = { ...f.msg, createTimeMs: cutoff + 1 }
      const first = f.begin(current)
      f.topics.saveSummary(f.msg.chatId, f.target.topicAnchor, '新摘要')
      const follow = { ...current, messageId: 'om_second', createTimeMs: cutoff + 2 }
      const second = f.begin(follow)
      const old = f.begin({ createTimeMs: cutoff - 1 })
      const replay = f.begin({ createTimeMs: cutoff }, true)
      expect(old.isLive()).toBe(false)
      expect(replay.isLive()).toBe(false)
      for (const [i, execution] of [first, second].entries()) {
        expect(execution.isLive()).toBe(true)
        await f.topics.recordReplyDelivery({
          bot: f.bot, msg: i ? follow : current, execution,
          sessionId: 'new-' + i, sent: { messageId: 'om_result_' + i },
        })
        execution.outcome = 'delivered'
        await execution.finish()
      }
      const before = f.read()
      expect(before).toMatchObject({ status: 'done', latestSessionId: 'new-1', turnCount: 2 })
      for (const [i, execution] of [old, replay, undefined].entries()) {
        await f.topics.recordReplyDelivery({
          bot: f.bot, msg: { ...f.msg, createTimeMs: cutoff - 1 }, execution,
          sessionId: 'old', sent: { messageId: 'om_late_' + i },
        })
        await execution?.finish()
      }
      expect(f.read()).toEqual(before)
    } finally { f.dispose() }
  })

  it.each(['human', 'explicit'])('keeps pending cards on %s reopen across sessions and isolates a shared session', async mode => {
    const f = fixture()
    const approval = { ...f.origin, interactionId: 'first', reason: 'approval' as const }
    const question = { ...f.origin, sessionId: 'peer', interactionId: 'second', reason: 'ask_user' as const }
    const other = { ...approval, interactionId: 'third', replyToMessageId: 'om_other' }
    try {
      await f.topics.markWaitingBySession(approval)
      await f.topics.markWaitingBySession(question)
      const closed = await f.topics.markDone(f.target)
      const follow = { createTimeMs: closed!.closedAtMs! + 1 }
      const separate = { ...follow, rootId: other.replyToMessageId, threadId: 'omt_other' }
      const execution = f.begin(separate)
      await f.topics.recordReplyDelivery({
        bot: f.bot, msg: { ...f.msg, ...separate }, sessionId: 'shared', execution,
        sent: { messageId: 'om_other_receipt', rootId: separate.rootId },
      })
      await execution.finish()
      expect(f.read()).toEqual(closed)
      await f.topics.markWaitingBySession(other)
      if (mode === 'human') await f.begin(follow).finish()
      else await f.topics.reopenTopic(f.target)
      expect(f.read().status).toBe('waiting')
      await f.topics.markActiveAfterInteractionBySession(approval)
      await f.topics.markActiveAfterInteractionBySession(approval)
      await f.topics.recordReplyDelivery({
        bot: f.bot, msg: { ...f.msg, ...follow }, sessionId: 'third', sent: { messageId: 'om_new_receipt' },
      })
      expect(f.read()).toMatchObject({ status: 'waiting', latestSessionId: 'third' })
      await f.topics.markActiveAfterInteractionBySession(question)
      expect(f.read().status).toBe('done')
      expect(f.store.topicRepo.getTopic(other.chatId, other.replyToMessageId)?.status).toBe('waiting')
      await f.topics.markActiveAfterInteractionBySession(other)
      expect(f.store.topicRepo.getTopic(other.chatId, other.replyToMessageId)?.status).toBe('unverified')
    } finally { f.dispose() }
  })

  it('closes the routed root instead of a command message or another topic on the same session', async () => {
    const f = fixture()
    try {
      const routeKey = 'cli_alpha:oc_team:om_root'
      f.store.upsertBinding({
        routeKey, sessionId: 'shared', botId: f.bot.id, larkAppId: f.bot.larkAppId, chatId: f.msg.chatId,
        chatType: 'group', workspaceName: 'demo', agentPreset: 'standard', workingDir: '.',
        trigger: 'mention', createdAtMs: Date.now(), lastActivityMs: Date.now(),
      })
      f.store.topicRepo.upsertTopic({
        chatId: f.msg.chatId, topicAnchor: 'om_other', ownerBotId: f.bot.id,
        latestSessionId: 'shared', nowMs: Date.now() + 1,
      })
      await handleSlashCommand({ ...f, unbindRoute: vi.fn() } as unknown as SlashCommandHost, {
        bot: f.bot, chatId: f.msg.chatId, chatType: 'group', messageId: 'om_command',
        routeKey, workingDir: '.', workspaceName: 'demo', command: { name: 'done', args: '' }, reply: vi.fn(),
      })
      expect(f.read().status).toBe('done')
      expect(f.store.topicRepo.getTopic(f.msg.chatId, 'om_other')?.status).toBe('active')
      expect(f.store.topicRepo.getTopic(f.msg.chatId, 'om_command')).toBeUndefined()
    } finally { f.dispose() }
  })

  it.each(['IGNORE', "ABORT, 'rejected'"])('does not archive or confirm rejected topic writes (%s)', async failure => {
    const f = fixture()
    try {
      f.store.db.exec(`CREATE TRIGGER reject_status BEFORE UPDATE OF status ON chat_topics
        BEGIN SELECT RAISE(${failure}); END`)
      const unbindRoute = vi.fn()
      for (const name of ['done', 'close'] as const) {
        const reply = vi.fn(async (_text: string) => {})
        await handleSlashCommand({ ...f, unbindRoute } as unknown as SlashCommandHost, {
          ...f.msg, bot: f.bot, chatType: 'group', command: { name, args: '' },
          routeKey: 'test:oc_team:om_root', workingDir: '.', workspaceName: 'demo', reply,
        })
        expect(reply).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('失败'))
      }
      expect(unbindRoute).not.toHaveBeenCalled()
      expect(f.read().status).toBe('active')
    } finally { f.dispose() }
  })
})
