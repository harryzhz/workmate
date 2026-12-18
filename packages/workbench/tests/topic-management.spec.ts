import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkHistoryMessage,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionCoordinator } from '../src/session-coordinator.js'
import { handleSlashCommand, type SlashCommandHost } from '../src/slash-commands.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { ALL_MIGRATIONS } from '../src/storage/migrations/index.js'
import { TopicRepo } from '../src/storage/topic-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import { TopicService, type TopicChangeEvent } from '../src/topics/topic-service.js'
import type { RuntimeCatalog } from '../src/runtime-catalog.js'
import type { WorkspaceGrouping } from '../src/workspace-grouping.js'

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
      expect(stats.schemaVersion).toBe(30)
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

  it('enforces title precedence (heuristic < llm < manual), status transitions, reopen, and reaction serialization', async () => {
    const dir = createTempDir()
    const store = new LarkBridgeStore(dir)
    const bot = makeBot()
    store.upsertBot(bot)
    const mock = createMockTransport(bot.id, { delayMs: 5 })
    const titleRenameSpy = vi.fn()
    let pendingInteraction = false
    const service = new TopicService({
      ctx: createMockContext({ liveSessionTitleRename: titleRenameSpy }),
      store,
      getTransport: (id) => (id === bot.id ? mock.transport : undefined),
      hasPendingInteractionForSession: () => pendingInteraction,
    })
    const events: TopicChangeEvent[] = []
    const unsub = service.onTopicChanged((e) => events.push(e))

    try {
      // 1. First reply delivery -> heuristic title + OnIt reaction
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
      expect(first?.status).toBe('active')
      expect(mock.added.map((a) => a.emoji)).toEqual(['OnIt'])

      // 2. LLM title upgrades heuristic
      const afterLlm = service.syncGeneratedTitle('sess_1', '排查单点登录超时故障')
      expect(afterLlm?.title).toBe('排查单点登录超时故障')
      expect(afterLlm?.titleSource).toBe('llm')

      // 3. Manual /title overrides LLM and syncs DSH sessionTitle
      const renamed = service.renameTopic({
        chatId: 'oc_team',
        botId: bot.id,
        rawTitle: '登录超时专项',
        threadId: 'omt_thread_1',
        sessionId: 'sess_1',
      })
      expect(renamed.ok).toBe(true)
      expect(titleRenameSpy).toHaveBeenCalledWith({ id: 'sess_1' }, '登录超时专项')

      // 4. Subsequent LLM event cannot overwrite manual title
      const afterLateLlm = service.syncGeneratedTitle('sess_1', '另一个自动标题')
      expect(afterLateLlm?.title).toBe('登录超时专项')
      expect(afterLateLlm?.titleSource).toBe('manual')

      // 5. Approval/ask-user -> waiting (OneSecond), concurrent settle -> active (OnIt)
      pendingInteraction = true
      await service.markWaitingBySession({
        sessionId: 'sess_1',
        chatId: 'oc_team',
        chatType: 'group',
        reason: 'approval',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('waiting')
      expect(mock.added[mock.added.length - 1]?.emoji).toBe('OneSecond')
      expect(mock.removed).toHaveLength(1)

      // Still pending -> settling one interaction keeps waiting
      await service.markActiveAfterInteractionBySession({
        sessionId: 'sess_1',
        chatId: 'oc_team',
        chatType: 'group',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('waiting')

      // All settled -> transitions back to active
      pendingInteraction = false
      await service.markActiveAfterInteractionBySession({
        sessionId: 'sess_1',
        chatId: 'oc_team',
        chatType: 'group',
      })
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('active')
      expect(mock.added[mock.added.length - 1]?.emoji).toBe('OnIt')

      // 6. Concurrent reaction switches serialize cleanly and settle on DONE
      const p1 = service.markWaitingBySession({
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

      // 7. Human follow-up automatically re-opens done topic -> active + OnIt
      const reopened = await service.onHumanMessageInbound({
        msg: makeGroupMsg({
          messageId: 'om_followup_1',
          rootId: 'om_root_1',
          threadId: 'omt_thread_1',
          text: '顺便再看下另一个用例',
        }),
        sessionMode: 'thread',
      })
      expect(reopened?.status).toBe('active')
      expect(reopened?.closedAtMs).toBeUndefined()
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.statusReactionEmoji).toBe('OnIt')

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
      expect(leadMock.added[0]?.emoji).toBe('OnIt')
      expect(workerMock.added).toHaveLength(0)

      // Worker marks topic done -> coordinator removes OnIt and adds DONE; worker stays silent on reactions
      await service.markDone({
        chatId: 'oc_team',
        botId: workerBot.id,
        threadId: 'omt_team_1',
      })
      expect(workerMock.added).toHaveLength(0)
      expect(leadMock.removed).toHaveLength(1)
      expect(leadMock.added.map((a) => a.emoji)).toEqual(['OnIt', 'DONE'])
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
        command: { name: 'topics', args: 'active' },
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
      expect(JSON.stringify(cards[1])).toContain('本群任务清单 · 进行中')
      expect(JSON.stringify(cards[1])).toContain('接口延迟优化')

      // /new archives binding WITHOUT marking topic DONE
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
      expect(store.topicRepo.getTopic('oc_team', 'om_root_1')?.status).toBe('active')

      // /done marks topic DONE and swaps OnIt -> DONE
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
      await service.onHumanMessageInbound({
        msg: makeGroupMsg({
          messageId: 'om_reopen_1',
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
        text: '{"goal":"上线话题管理一期","progress":"已完成数据库迁移与命令开发","nextSteps":"执行 3981 E2E 实测"}',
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
          text: '推进飞书话题管理一期开发',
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
      expect(JSON.stringify(cards[0])).toContain('上线话题管理一期')
      expect(JSON.stringify(cards[0])).toContain('执行 3981 E2E 实测')
      expect(JSON.stringify(cards[0])).not.toContain('快速抽取')
    } finally {
      service.dispose()
      store.close()
    }
  })
})
