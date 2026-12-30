import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { LarkReminderItemSchema } from '@workmate/channel-lark'
import type { InboundLarkMessage, LarkBotTransport, LarkHistoryMessage } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import {
  INSTANCE_LOCK_FILENAME,
  InstanceLock,
  InstanceLockConflictError,
} from '../src/instance-lock.js'
import { LarkBridgeStore } from '../src/store.js'
import {
  MAX_AUTO_RESUME_AGE_MS,
  MAX_AUTO_RESUME_TOTAL_AGE_MS,
  MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS,
  canAutoResumePendingTurn,
  inspectPersistedTurnCompletion,
} from '../src/turn-recovery.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-lark-resilience-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeToolCallStream(args: Record<string, unknown>): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: 'tc_res_1' as never,
          name: 'route_message',
          arguments: JSON.stringify(args),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot-res',
    larkAppId: 'cli_res_1',
    botOpenId: 'ou_bot_res',
    messageId: 'om_msg_1',
    chatId: 'oc_team_res',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_alex',
    senderType: 'user',
    text: '你好',
    rawContent: '{}',
    mentions: [],
    imageKeys: [],
    createTimeMs: Date.now(),
    ...overrides,
  }
}

interface ThreadControls {
  readonly manualTurnControl?: boolean
  readonly beforeAcquire?: (phase: 'create' | 'resume', sessionId: string) => Promise<void>
  readonly beforeRead?: () => Promise<void>
}

function createFakeHostContext(options: ThreadControls & {
  readonly triageStream?: (opts: GenerateOptions) => AsyncIterable<StreamChunk>
  readonly workerReply?: (prompt: string, turn: number) => string
  readonly persistedEventsBySession?: Map<string, readonly SessionEvent[]>
} = {}) {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const agents = new Map<string, { session: Session; followup: (msg: unknown) => void }>()
  const triagePrompts: string[] = []
  const submittedWorkerPrompts: string[] = []
  const submittedSessionIds: string[] = []
  const disposedSessionIds: string[] = []
  const archiveSession = vi.fn(async (_sessionId: string) => true)
  const pendingResolvers: Array<(replyText: string) => void> = []
  let turnSeq = 0

  const emit = (session: Session, event: SessionEvent) => {
    for (const fn of [...listeners]) fn(session, event)
  }

  const makeAgent = (sessionId: string, cwd: string, agentPreset: string) => {
    const session = {
      id: sessionId,
      header: { cwd, agentPreset },
      snapshotEvents: () => options.persistedEventsBySession?.get(sessionId) ?? [],
    } as unknown as Session
    const agent = {
      session,
      followup: (userMsg: { id?: string; content: Array<{ type: string; text?: string }> }) => {
        const turn = ++turnSeq
        const promptText = userMsg.content.map((b) => b.text ?? '').join('\n')
        submittedWorkerPrompts.push(promptText)
        submittedSessionIds.push(sessionId)
        emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
        emit(session, { type: 'user/message', data: { id: userMsg.id, turn } } as unknown as SessionEvent)
        const finish = (replyText: string) => {
          emit(session, {
            type: 'assistant/message',
            data: {
              turn,
              message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
            },
          } as unknown as SessionEvent)
          emit(session, {
            type: 'turn/end',
            data: { turn, reason: { kind: 'completed' } },
          } as unknown as SessionEvent)
        }
        if (options.manualTurnControl) {
          pendingResolvers.push(finish)
        } else {
          const replyText = options.workerReply
            ? options.workerReply(promptText, turn)
            : `回复 #${turn}`
          queueMicrotask(() => finish(replyText))
        }
      },
    }
    agents.set(sessionId, agent)
    return { agent, dispose: vi.fn(async () => {
      disposedSessionIds.push(sessionId)
      if (agents.get(sessionId) === agent) agents.delete(sessionId)
    }) }
  }

  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: (key: string) => {
      if (key === 'workspaceRegistry') {
        return {
          list: () => [],
          archivedSessionIds: [] as string[],
          create: async (cwd: string, title?: string) => ({
            id: 'ws-res',
            title: title ?? 'demo',
            cwd,
            sessionIds: [] as string[],
            setTitle: vi.fn(),
            attachSession: vi.fn(),
          }),
          archiveSession,
        }
      }
      if (key === 'sessionPersistence' && (options.persistedEventsBySession || options.beforeRead)) {
        return {
          open: async (sid: string) => {
            const events = options.persistedEventsBySession?.get(String(sid)) ?? []
            return {
              header: { cwd: '/Users/demo/project' },
              read: async (offset: number, limit: number) => {
                if (options.beforeRead) await options.beforeRead()
                return { events: events.slice(offset, offset + limit) }
              },
              close: async () => {},
            }
          },
        }
      }
      return undefined
    },
    inject: vi.fn(),
    effect: () => () => {},
    on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listConfigurableProviders: () => [
        { provider: 'deepseek', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
      ],
      listModels: async () => [{ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      resolveModelInfo: async (provider: string, model: string) => ({
        provider,
        id: model,
        name: model,
      }),
      stream: (opts: GenerateOptions) => {
        const userBlocks = opts.messages?.[0]?.content ?? []
        const userText = userBlocks
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join('\n')
        triagePrompts.push(userText)
        if (options.triageStream) return options.triageStream(opts)
        return makeToolCallStream({ action: 'silent', reason: '默认静默' })
      },
    },
    sessions: {
      get: (id: string) => agents.get(String(id))?.session,
    },
    agents: {
      get: (id: string) => agents.get(String(id)),
      create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
        if (options.beforeAcquire) await options.beforeAcquire('create', opts.sessionId)
        return makeAgent(opts.sessionId, opts.meta.cwd, opts.meta.agentPreset)
      },
      resume: async (opts: { resumeSessionId: string }) => {
        if (options.beforeAcquire) await options.beforeAcquire('resume', opts.resumeSessionId)
        return makeAgent(String(opts.resumeSessionId), '/Users/demo/project', 'standard')
      },
    },
  } as unknown as Context

  return {
    ctx,
    triagePrompts,
    submittedWorkerPrompts,
    submittedSessionIds,
    disposedSessionIds,
    archiveSession,
    resolveNextTurn: (reply: string) => pendingResolvers.shift()?.(reply),
    pendingTurnCount: () => pendingResolvers.length,
  }
}

function seedBotAndGroup(store: LarkBridgeStore, workDir: string) {
  store.upsertBot({
    id: 'bot-res',
    name: 'ResBot',
    enabled: true,
    larkAppId: 'cli_res_1',
    larkAppSecret: 'sec_test_value',
    defaultWorkingDir: workDir,
    agentPreset: 'standard',
    provider: 'deepseek',
    model: 'deepseek-chat',
    useInteractiveCard: false,
    router: {
      enabled: true,
      provider: 'deepseek',
      model: 'deepseek-chat',
      scope: 'passive_only',
      timeoutMs: 5000,
      recentMessageCount: 6,
      contextTtlMinutes: 30,
      includeLastReply: true,
      coalesceQueuedMessages: true,
    },
  })
  store.upsertGroup({
    botId: 'bot-res',
    chatId: 'oc_team_res',
    chatName: '研发协作群',
    enabled: true,
    replyMode: 'new-topic',
    sessionMode: 'thread',
    mentionTriggerMode: 'mention_and_active_thread',
    listener: {
      enabled: true,
      name: '工作日常',
      prompt: '过滤噪音，关注实质问题',
      scope: 'all',
      replyMode: 'reply',
      sessionMode: 'thread',
      allowSilentEmptyReply: true,
      autoCloseAfterCompletion: false,
      senderFilterMode: 'include_only',
      senderOpenIds: ['ou_alex'],
      excludeKeywords: ['@'],
    },
  })
}

function seedMultiBotGroup(store: LarkBridgeStore, workDir: string) {
  seedBotAndGroup(store, workDir)
  store.upsertBot({
    id: 'bot-peer', name: 'PeerBot', enabled: true, larkAppId: 'cli_peer',
    larkAppSecret: 'sec_test_value', defaultWorkingDir: workDir, agentPreset: 'standard',
  })
  store.upsertGroup({
    botId: 'bot-peer', chatId: 'oc_team_res', enabled: true, collab: { enabled: false },
  })
}

function createFakeTransport(options: {
  readonly listMessages?: (opts: { chatId: string; threadId?: string; limit?: number }) => Promise<LarkHistoryMessage[]>
} = {}) {
  const sentReplies: Array<{ replyToMessageId?: string; text?: string; card?: unknown }> = []
  const removedReactions: Array<{ messageId: string; reactionId: string }> = []
  let reactionSeq = 0
  let paused = false

  const transport = {
    state: { botOpenId: 'ou_bot_res', connected: true },
    get paused() {
      return paused
    },
    addReaction: vi.fn(async () => `react_${++reactionSeq}`),
    removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
      removedReactions.push({ messageId, reactionId })
    }),
    sendReply: vi.fn(async (opts: { replyToMessageId?: string; text?: string; card?: unknown }) => {
      sentReplies.push(opts)
      return {
        messageId: `om_bot_reply_${sentReplies.length}`,
        rootId: opts.replyToMessageId,
        threadId: `omt_thread_${sentReplies.length}`,
      }
    }),
    resolveUserSummary: vi.fn(async (openId: string) => {
      if (openId === 'ou_alex') return { openId, name: 'Alex' }
      if (openId === 'ou_sam') return { openId, name: 'Sam' }
      return undefined
    }),
    getCachedUserName: vi.fn((openId?: string) => (openId === 'ou_sam' ? 'Sam' : undefined)),
    listMessages: vi.fn(async (opts: { chatId: string; threadId?: string; limit?: number }) => {
      if (options.listMessages) return options.listMessages(opts)
      return []
    }),
    pauseInbound: vi.fn(async () => {
      paused = true
      transport.state.connected = false
    }),
    start: vi.fn(async () => {
      paused = false
      transport.state.connected = true
    }),
    stop: vi.fn(async () => {
      paused = true
      transport.state.connected = false
    }),
  }

  return { transport: transport as unknown as LarkBotTransport, raw: transport, sentReplies, removedReactions }
}

describe('Restart resilience, triage context persistence/backfill & graceful drain', () => {
  it('persists triage group context (including ignored messages, worker replies & ephemeral quick-reply threads) across restart', async () => {
    const dir = makeTempDir()
    const workDir = makeTempDir('dsh-lark-wd-')
    const store1 = new LarkBridgeStore(dir)
    seedMultiBotGroup(store1, workDir)

    let triageAction: 'quick_reply' | 'handoff' | 'silent' = 'quick_reply'
    const host1 = createFakeHostContext({
      triageStream: () =>
        triageAction === 'quick_reply'
          ? makeToolCallStream({
              action: 'quick_reply',
              reason: '轻松打招呼',
              reply_text: '在的，有什么需要帮看的随时说～',
            })
          : makeToolCallStream({ action: triageAction, reason: '需要处理' }),
    })

    const manager1 = new LarkBridgeManager(
      host1.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store1,
    )
    const { transport: t1 } = createFakeTransport()
    manager1.connections.transports.set('bot-res', { config: store1.getBot('bot-res')!, transport: t1 })

    const now = Date.now()
    // 1. Ignored group message from non-allowlisted member `ou_sam` still enters chat-level triage context.
    await manager1.inbound.handleInbound(
      'bot-res',
      t1,
      makeMsg({
        messageId: 'om_ignored_sam_1',
        senderOpenId: 'ou_sam',
        text: '刚发布了网关限流配置变更',
        createTimeMs: now - 5_000,
      }),
    )

    // 2. Direct @Bot turn produces a worker reply -> synced into chatScopeKey too.
    await manager1.inbound.handleInbound(
      'bot-res',
      t1,
      makeMsg({
        messageId: 'om_mention_1',
        senderOpenId: 'ou_alex',
        text: '@_bot 确认下发布窗口',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
        createTimeMs: now - 4_000,
      }),
    )

    // 3. Passive listener message gets quick_reply -> creates persisted ephemeral thread + alias.
    await manager1.inbound.handleInbound(
      'bot-res',
      t1,
      makeMsg({
        messageId: 'om_qr_1',
        senderOpenId: 'ou_alex',
        text: '在吗？',
        createTimeMs: now - 2_000,
      }),
    )

    await manager1.stop()
    store1.close()

    // 4. Cold restart: reopen SQLite store and spin up a brand new LarkBridgeManager.
    const store2 = new LarkBridgeStore(dir)
    triageAction = 'handoff'
    const host2 = createFakeHostContext({
      triageStream: () => makeToolCallStream({ action: 'handoff', reason: '升级正式排查' }),
    })
    const manager2 = new LarkBridgeManager(
      host2.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store2,
    )
    const { transport: t2 } = createFakeTransport()
    manager2.connections.transports.set('bot-res', { config: store2.getBot('bot-res')!, transport: t2 })

    // 4a. Top-level listener message after restart sees ignored Sam message + Bot's worker reply + router reply.
    await manager2.inbound.handleInbound(
      'bot-res',
      t2,
      makeMsg({
        messageId: 'om_after_restart_top',
        senderOpenId: 'ou_alex',
        text: '刚那个限流变更生效了吗',
        createTimeMs: Date.now(),
      }),
    )
    expect(host2.triagePrompts[0]).toContain('<recent_context>')
    expect(host2.triagePrompts[0]).toContain('[Sam] 刚发布了网关限流配置变更')
    expect(host2.triagePrompts[0]).toContain('[智能体] 回复 #1')
    expect(host2.triagePrompts[0]).toContain('[智能分流] 在的，有什么需要帮看的随时说～')

    // 4b. Follow-up inside the pre-restart quick_reply thread still resolves ephemeralThread and injects handoff context!
    await manager2.inbound.handleInbound(
      'bot-res',
      t2,
      makeMsg({
        messageId: 'om_after_restart_followup',
        rootId: 'om_qr_1',
        threadId: 'omt_thread_2',
        senderOpenId: 'ou_sam', // Excluded from passive listening, so only the delivered quick reply can admit this.
        text: '帮我查下最近错误日志',
        createTimeMs: Date.now() + 100,
      }),
    )
    const followup = host2.submittedWorkerPrompts.find(p => p.includes('帮我查下最近错误日志'))
    expect(followup).toContain('trigger="active-thread"')
    expect(followup).toContain('<triage_handoff_context>')
    expect(followup).toContain('在的，有什么需要帮看的随时说～')

    await manager2.stop()
    store2.close()
  })

  function openUnansweredReplay(mentionCount: number, manualTurnControl = false) {
    const dir = makeTempDir()
    const before = new LarkBridgeStore(dir)
    const now = Date.now()
    const topic = { rootId: 'om_root', threadId: 'omt_thread_1', senderOpenId: 'ou_sam' }
    const target = {
      botId: 'bot-res', chatId: 'oc_team_res', sessionId: 'session-unacknowledged',
      routeKey: 'cli_res_1:oc_team_res:om_root',
    }
    const pending = {
      ...target, replyMode: 'new-topic', targetTurn: 1, status: 'interrupted',
      allowSilentEmptyReply: false, interruptKind: 'graceful_shutdown', interruptedAtMs: now - 500,
    } as const
    try {
      seedMultiBotGroup(before, dir)
      before.upsertBinding({
        ...target, larkAppId: 'cli_res_1', chatType: 'group', workspaceName: 'ws',
        workingDir: dir, agentPreset: 'standard', trigger: 'mention', hasReplied: true,
        createdAtMs: now - 3_000, lastActivityMs: now - 1_000,
      })
      for (let index = 0; index < mentionCount; index++) {
        const messageId = `om_call_${index}`
        before.upsertPendingTurn({
          ...pending, id: `pt-call-${index}`, messageId, trigger: 'mention', startedAtMs: now - 2_000 + index,
          inboundMsg: makeMsg({
            ...topic, messageId, text: '@_bot 核对发布结果',
            mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
          }),
        })
      }
      before.upsertPendingTurn({
        ...pending, id: 'pt-extra', messageId: 'om_extra', trigger: 'active-thread', startedAtMs: now - 1_000,
        inboundMsg: makeMsg({ ...topic, messageId: 'om_extra', text: '也检查回滚记录' }),
      })
    } finally {
      before.close()
    }

    const reopen = () => {
      const store = new LarkBridgeStore(dir)
      const host = createFakeHostContext({ manualTurnControl, workerReply: () => '核对完成' })
      const manager = new LarkBridgeManager(host.ctx, {
        dataDir: dir, publicBaseUrl: 'http://127.0.0.1:3880', idleSweepIntervalMs: 0,
        maxAuditEvents: 100, autoInstallCliAndSkill: false, enableInstanceLock: false,
      }, store)
      const { transport, sentReplies } = createFakeTransport()
      manager.connections.transports.set(target.botId, { config: store.getBot(target.botId)!, transport })
      const { botId, chatId } = target
      const bot = store.getBot(botId)!
      if (manualTurnControl) store.upsertBot({ ...bot, receivedReactionEmoji: 'NONE', router: { enabled: false } })
      const recall = (index: number) => manager.inbound.handleMessageRecalled(botId, transport, {
        botId, chatId, larkAppId: bot.larkAppId, messageId: `om_call_${index}`, recallType: 'message_owner',
      })
      const send = (messageId: string) => manager.inbound.handleInbound(
        botId, transport, makeMsg({ ...topic, messageId, text: messageId }),
      )
      const queued = (id: string) => manager.inbound.listActiveTurnSummaries()
        .some(turn => turn.messageId === id && turn.trigger === 'active-thread')
      return { now, topic, target, store, host, manager, sentReplies, recall, send, queued }
    }
    return { ...reopen(), reopen }
  }

  it.each([true, false])('requires a same-batch human mention to recover before the first reply (mention=%s)', async (withMention) => {
    const { now, topic, target, store, host, manager, sentReplies } = openUnansweredReplay(withMention ? 1 : 0)
    try {
      const recovered = await manager.recoverStalePendingTurns(undefined, now)
      await manager.inbound.waitForRecoveries()
      expect(recovered).toBe(withMention ? 2 : 1)
      expect(store.listPendingTurns()).toHaveLength(0)
      expect(host.submittedWorkerPrompts).toHaveLength(withMention ? 1 : 0)
      if (withMention) {
        expect(host.submittedWorkerPrompts[0]).toContain('核对发布结果')
        expect(host.submittedWorkerPrompts[0]).toContain('也检查回滚记录')
        expect(store.getBinding(`cli_res_1:oc_team_res:${topic.threadId}`)?.sessionId).toBe(target.sessionId)
        expect(sentReplies).toMatchObject([{ replyToMessageId: 'om_extra', text: '核对完成' }])
      }
    } finally {
      await manager.stop()
      store.close()
    }
  })

  it.each([1, 2])('stops admitting supplements when the last of %i replayed mentions is withdrawn', async count => {
    const { now, store, host, manager, sentReplies, recall, send, queued } = openUnansweredReplay(count, true)
    try {
      expect(await manager.recoverStalePendingTurns(undefined, now)).toBe(count + 1)
      await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))
      let valid: Promise<void> | undefined
      if (count === 2) {
        recall(0)
        valid = send('om_valid')
        await vi.waitFor(() => expect(queued('om_valid')).toBe(true))
      }
      recall(count - 1)
      let finished = false
      const denied = send('om_withdrawn').then(() => { finished = true })
      await vi.waitFor(() => expect(finished || queued('om_withdrawn')).toBe(true))
      expect(sentReplies).toHaveLength(0)
      expect(queued('om_withdrawn')).toBe(false)
      await denied
      host.resolveNextTurn('核对完成')
      if (valid) {
        await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))
        host.resolveNextTurn('<no_reply/>')
        await valid
      }
      await manager.inbound.waitForRecoveries()
      expect(host.submittedWorkerPrompts).toHaveLength(count)
      expect(host.submittedWorkerPrompts.join('\n')).not.toContain('om_withdrawn')
      expect(sentReplies).toHaveLength(1)
      const afterReply = send('om_after_reply')
      await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))
      host.resolveNextTurn('<no_reply/>')
      await afterReply
      expect(host.submittedWorkerPrompts.at(-1)).toContain('om_after_reply')
    } finally {
      host.resolveNextTurn('核对完成')
      await manager.inbound.waitForRecoveries()
      await manager.stop()
      store.close()
    }
  })

  it.each([
    { scenario: 'kept', count: 1, before: [], after: [], admitted: true },
    { scenario: 'withdrawn before restart', count: 1, before: [0], after: [], admitted: false },
    { scenario: 'withdrawn after restart', count: 1, before: [], after: [0], admitted: false },
    { scenario: 'withdrawn while recovery is idle', count: 1, before: [], after: [], idle: true, admitted: false },
    { scenario: 'missing from a legacy merged snapshot', count: 1, before: [], after: [], legacy: true, admitted: false },
    { scenario: 'one of two left', count: 2, before: [0], after: [], admitted: true },
    { scenario: 'both withdrawn', count: 2, before: [0], after: [1], admitted: false },
  ])('resumes the accepted supplement on a second restart with original mentions $scenario', async input => {
    const first = openUnansweredReplay(input.count, true)
    try {
      expect(await first.manager.recoverStalePendingTurns(undefined, first.now)).toBe(input.count + 1)
      await vi.waitFor(() => expect(first.host.pendingTurnCount()).toBe(1))
      input.before.forEach(first.recall)
      expect(first.sentReplies).toHaveLength(0)
    } finally {
      await first.manager.stop()
      first.host.resolveNextTurn('清理')
      await first.manager.inbound.waitForRecoveries()
      first.store.close()
    }

    if ('idle' in input) {
      const idle = first.reopen()
      idle.recall(0)
      await idle.manager.stop()
      idle.store.close()
    }
    const { manager, host, store, sentReplies, recall, send, queued } = first.reopen()
    try {
      if ('legacy' in input) {
        const row = store.listPendingTurns()[0]!
        const { replayMentionIds: _ids, ...msg } = row.inboundMsg!
        store.upsertPendingTurn({
          ...row, inboundMsg: { ...msg, mentions: [{ key: '@_bot', openId: 'ou_bot_res' }] },
        })
      }
      expect(await manager.recoverStalePendingTurns()).toBe(1)
      await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))
      expect(host.submittedWorkerPrompts[0]).toContain('也检查回滚记录')
      expect(queued('om_extra')).toBe(true)
      input.after.forEach(recall)
      let finished = false
      const incoming = send('om_third').then(() => { finished = true })
      await vi.waitFor(() => expect(finished || queued('om_third')).toBe(true))
      expect(sentReplies).toHaveLength(0)
      expect(queued('om_third')).toBe(input.admitted)
      host.resolveNextTurn('核对完成')
      if (input.admitted) {
        await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))
        host.resolveNextTurn('<no_reply/>')
      }
      await Promise.all([incoming, manager.inbound.waitForRecoveries()])
      expect(host.submittedWorkerPrompts).toHaveLength(input.admitted ? 2 : 1)
      expect(sentReplies).toMatchObject([{ replyToMessageId: 'om_extra', text: '核对完成' }])
    } finally {
      host.resolveNextTurn('清理')
      await manager.inbound.waitForRecoveries()
      await manager.stop()
      store.close()
    }
  })

  function openManagedThread(dir: string, controls: ThreadControls = {}) {
    const botId = 'bot-res'
    const chatId = 'oc_team_res'
    const root = 'cli_res_1:oc_team_res:om_root'
    const native = 'cli_res_1:oc_team_res:omt_native'
    const sibling = 'cli_res_1:oc_team_res:om_sibling'
    const topic = { rootId: 'om_root', threadId: 'omt_native' }
    const mention = { text: '@_bot 检查', mentions: [{ key: '@_bot', openId: 'ou_bot_res' }] }
    const store = new LarkBridgeStore(dir)
    if (!store.getBot(botId)) seedMultiBotGroup(store, dir)
    const host = createFakeHostContext({
      ...controls,
      triageStream: () => makeToolCallStream({ action: 'quick_reply', reason: '问候', reply_text: '旧快回' }),
      workerReply: () => '已处理',
    })
    const manager = new LarkBridgeManager(host.ctx, {
      dataDir: dir, publicBaseUrl: 'http://127.0.0.1:3880', idleSweepIntervalMs: 0,
      maxAuditEvents: 100, autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    const { transport, raw, sentReplies } = createFakeTransport()
    manager.connections.transports.set(botId, { config: store.getBot(botId)!, transport })
    raw.sendReply.mockImplementation(async opts => {
      sentReplies.push(opts)
      return { ...topic, messageId: `om_reply_${sentReplies.length}` }
    })
    const send = (messageId: string, patch: Partial<InboundLarkMessage> = {}) => manager.inbound.handleInbound(
      botId, transport, makeMsg({ ...topic, senderOpenId: 'ou_sam', messageId, ...patch }),
    )
    const remind = async (replyToMessageId = 'om_child', destination = topic) => {
      raw.sendReply.mockResolvedValueOnce({ ...destination, messageId: 'om_reminder' })
      const now = Date.now()
      await manager.facade.deliverReminderOutput({
        sessionId: 'reminder', markdown: '跟进', isError: false,
        item: LarkReminderItemSchema.parse({
          id: 'task', title: '提醒', prompt: '跟进', status: 'running',
          scheduledAt: new Date(now).toISOString(), createdAtMs: now, updatedAtMs: now,
          origin: { botId, chatId, chatType: 'group', deliveryMode: 'thread', replyToMessageId },
        }),
      })
    }
    return { store, host, manager, raw, send, sentReplies, remind, botId, chatId, root, native, topic, mention, sibling }
  }

  it.each(['worker', 'quick', 'late worker', 'late quick', 'interrupted worker'])(
    'does not revive a previous %s after a reminder takes over, /new and a database reopen',
    async mode => {
      const dir = makeTempDir()
      const interrupted = mode === 'interrupted worker'
      const first = openManagedThread(dir, { manualTurnControl: interrupted })
      const { botId, root, native, topic, mention, sibling } = first
      const receipt = Promise.withResolvers<void>()
      let pending: Promise<void> | undefined
      try {
        first.manager.triage.context.recordEphemeralQuickReply({
          routeKey: sibling, aliasRouteKeys: ['cli_res_1:oc_team_res:omt_sibling'],
          confirmedBotId: botId, trigger: 'listener', userText: '你好', routerReply: '另一个话题',
        })
        const late = mode.startsWith('late')
        if (late) first.raw.sendReply.mockImplementationOnce(async () => {
          await receipt.promise
          return { ...topic, messageId: 'om_late' }
        })
        pending = first.send('om_start', mode.endsWith('quick') ? { senderOpenId: 'ou_alex' } : mention)
        if (interrupted) await vi.waitFor(() => expect(first.host.pendingTurnCount()).toBe(1))
        else if (late) await vi.waitFor(() => expect(first.raw.sendReply).toHaveBeenCalledTimes(1))
        else await pending
        await first.remind()
        expect(first.store.getBinding(native)?.sessionId).toBe('reminder')
        await first.send('om_reset', { text: '/new' })
        expect(first.sentReplies.at(-1)?.text).toContain('已归档当前会话')
        expect(first.store.getBinding(native)).toBeUndefined()
        receipt.resolve()
        if (!interrupted) await pending
        expect(first.store.getBinding(root)).toBeUndefined()
        expect(first.store.getBinding(native)).toBeUndefined()
        expect(first.manager.triage.context.hasEphemeralThread(root)).toBe(false)
      } finally {
        receipt.resolve()
        await first.manager.stop()
        first.host.resolveNextTurn('清理')
        await pending
        first.store.close()
      }

      const next = openManagedThread(dir)
      try {
        await next.manager.recoverStalePendingTurns()
        await next.manager.inbound.waitForRecoveries()
        expect(next.store.listPendingTurns()).toHaveLength(0)
        await next.send('om_both')
        await next.send('om_thread_only', { rootId: undefined })
        expect(next.host.submittedWorkerPrompts).toHaveLength(0)
        expect(next.manager.triage.context.hasEphemeralThread(sibling)).toBe(true)
        await next.send('om_fresh', mention)
        expect(next.host.submittedWorkerPrompts[0]).not.toContain('旧快回')
        await next.send('om_continue', { rootId: undefined })
        expect(next.host.submittedWorkerPrompts).toHaveLength(2)
        expect(next.store.getBinding(native)?.threadReplyConfirmed).toBe(true)
      } finally {
        await next.manager.stop()
        next.store.close()
      }
    },
  )

  it('lets submitted work finish after /new without running the old queue or confirming the fresh session', async () => {
    const h = openManagedThread(makeTempDir(), { manualTurnControl: true })
    const { host, manager, store, root, native, send } = h
    const running = send('om_running', h.mention)
    try {
      await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))
      const old = host.submittedSessionIds[0]!
      const queued = send('om_waiting', { text: '旧会话排队任务' })
      await vi.waitFor(() => expect(store.listPendingTurns()).toContainEqual(
        expect.objectContaining({ messageId: 'om_waiting', sessionId: old }),
      ))
      await send('om_reset', { text: '/new' })
      expect(store.getBinding(root)).toBeUndefined()
      expect(host.disposedSessionIds).toEqual([])
      expect(host.archiveSession).not.toHaveBeenCalled()
      const fresh = send('om_fresh', h.mention)
      await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(2))
      const current = store.getBinding(root)!.sessionId
      expect(current).not.toBe(old)
      host.resolveNextTurn('旧任务完成')
      await running
      expect(store.getBinding(root)?.sessionId).toBe(current)
      expect(store.getBinding(root)?.threadReplyConfirmed).toBeFalsy()
      host.resolveNextTurn('新任务完成')
      await Promise.all([queued, fresh])
      expect(host.submittedSessionIds).toEqual([old, current])
      expect(host.disposedSessionIds).toEqual([old])
      expect(host.archiveSession.mock.calls.map(([id]) => id)).toEqual([old])
      expect(h.sentReplies.filter(r => r.replyToMessageId !== 'om_reset').map(r => r.text))
        .toEqual(['旧任务完成', '新任务完成'])
      expect(store.getBinding(native)?.sessionId).toBe(current)
      expect(store.listPendingTurns()).toHaveLength(0)
    } finally {
      while (host.pendingTurnCount()) host.resolveNextTurn('清理')
      await manager.stop()
      store.close()
    }
  })

  it('releases the idle worker when a reminder takes over via a child message', async () => {
    const h = openManagedThread(makeTempDir())
    try {
      await h.send('om_first', h.mention)
      const old = h.store.getBinding(h.native)!.sessionId
      expect(h.manager.sessions.getActorState(old)).toBe('idle')
      await h.remind('om_child')
      expect(h.store.getBinding(h.native)?.sessionId).toBe('reminder')
      expect(h.store.getBindingBySessionId(old)).toBeUndefined()
      expect(h.host.disposedSessionIds).toEqual([old])
      expect(h.manager.sessions.getActorState(old)).toBeUndefined()
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  function openCollabThread(lookup = false) {
    const h = openManagedThread(makeTempDir())
    const { store, botId, chatId } = h
    const remote = { key: '@_remote', name: 'Remote', openId: 'ou_remote' }
    const group = store.getGroup(botId, chatId)!
    store.upsertBot({ ...store.getBot(botId)!, receivedReactionEmoji: 'NONE', router: { enabled: false } })
    store.upsertGroup({
      ...group, listener: { ...group.listener, enabled: false },
      collab: {
        enabled: true, autoLocalPeers: false, multiMentionWaitSec: 3,
        coordinatorOpenId: lookup ? undefined : remote.openId,
        peers: lookup ? [{ openId: 'local:bot-peer', name: 'PeerBot', localBotId: 'bot-peer' }]
          : [{ openId: remote.openId, name: remote.name, larkAppId: 'cli_remote' }],
      },
    })
    const poll = vi.fn(async () => [])
    Object.assign(h.raw, { listMessageReactions: poll })
    return { ...h, remote, poll }
  }

  it.each([
    'timeout', 'claimed', 'unconfirmed', 'other-topic', 'reset', 'reset-fresh',
    'root-reminder', 'child-reminder', 'child-reminder-reset-fresh',
  ])('scopes remote claim waits to the original thread (%s)', async change => {
    const h = openCollabThread()
    const { manager, store, host, send, remote, root, native } = h
    const messageId = 'om_arbitration'
    const backoff = manager.backoffCoordinator
    let waiting: Promise<void> | undefined
    try {
      if (change !== 'unconfirmed') await send('om_initial', h.mention)
      const prior = store.getBinding(native)?.sessionId
      expect(Boolean(prior)).toBe(change !== 'unconfirmed')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      waiting = send(messageId, { text: '@_remote @_bot 待仲裁的旧输入', mentions: [remote, ...h.mention.mentions] })
      await vi.advanceTimersByTimeAsync(0)
      expect(backoff['waiters'].has(messageId)).toBe(true)
      expect(vi.getTimerCount()).toBe(2)
      if (!prior) {
        await send('om_during')
        expect(host.submittedSessionIds).toEqual([])
        expect(store.getBinding(native)).toBeUndefined()
      }
      if (change === 'claimed' || !prior) {
        backoff.observeReaction({ messageId, operatorType: 'app', operatorOpenId: remote.openId })
      }
      if (change === 'other-topic') {
        await h.remind('om_other', { rootId: 'om_other', threadId: 'omt_other' })
        expect(store.getBinding('cli_res_1:oc_team_res:omt_other')?.sessionId).toBe('reminder')
      }
      if (change.includes('reminder')) {
        await h.remind(change.startsWith('root') ? h.topic.rootId : 'om_child')
        expect(store.getBinding(native)?.sessionId).toBe('reminder')
        expect(store.getBindingBySessionId(prior!)).toBeUndefined()
      }
      if (change.includes('reset')) {
        await send('om_reset', { text: '/new' })
        expect(h.sentReplies.at(-1)?.text).toContain('已归档当前会话')
        expect(store.getBinding(native)).toBeUndefined()
      }
      const timeout = change === 'timeout' || change === 'other-topic'
      await vi.advanceTimersByTimeAsync(0)
      expect.soft(backoff['waiters'].has(messageId)).toBe(timeout)
      expect.soft(vi.getTimerCount()).toBe(timeout ? 2 : 0)
      const fresh = change.endsWith('fresh')
      if (fresh) await send('om_fresh', h.mention)
      const owner = store.getBinding(native)?.sessionId
      const rootOwner = store.getBinding(root)?.sessionId
      if (timeout) expect(owner).toBe(prior)
      if (fresh) {
        expect(owner).toBeTruthy()
        expect([prior, 'reminder']).not.toContain(owner)
      }
      await vi.advanceTimersByTimeAsync(3_000)
      await waiting
      expect.soft(h.poll).toHaveBeenCalledTimes(timeout ? 1 : 0)
      expect(backoff['waiters'].size).toBe(0)
      expect(host.submittedWorkerPrompts.filter(p => p.includes('待仲裁的旧输入'))).toHaveLength(timeout ? 1 : 0)
      expect(host.submittedSessionIds).toEqual([prior, (timeout || fresh) && owner].filter(Boolean))
      expect(h.sentReplies.filter(r => r.replyToMessageId === messageId)).toHaveLength(timeout ? 1 : 0)
      expect(store.getBinding(root)?.sessionId).toBe(rootOwner)
      expect(store.getBinding(native)?.sessionId).toBe(owner)
      const count = host.submittedSessionIds.length
      await send('om_probe', { rootId: undefined })
      expect(host.submittedSessionIds.slice(count)).toEqual(owner ? [owner] : [])
      expect(store.listPendingTurns()).toEqual([])
      expect(manager.inbound.getActiveCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      await manager.stop()
      await waiting
      store.close()
    }
  })

  it.each(['peer lookup', 'peer history'])('drops input reset during %s before routing', async phase => {
    const lookup = phase === 'peer lookup'
    const h = openCollabThread(lookup)
    const { manager, store, host, send, remote, native } = h
    const release = Promise.withResolvers<void>()
    const loaded = release.promise.then(() => ({}))
    let waiting: Promise<void> | undefined
    try {
      await send('om_initial', h.mention)
      const prior = store.getBinding(native)!.sessionId
      const load = lookup
        ? vi.spyOn(manager.peerCollab, 'ensureLocalPeerOpenIds').mockReturnValueOnce(loaded)
        : vi.spyOn(manager.peerCollab, 'resolveInboundCollabSnapshot').mockReturnValueOnce(loaded)
      waiting = send('om_before', lookup
        ? { text: '@_bot @_remote 旧任务', mentions: [...h.mention.mentions, remote] }
        : { ...h.mention, text: '@_bot 旧任务', senderType: 'bot', senderOpenId: remote.openId })
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
      await send('om_reset', { text: '/new' })
      expect(store.getBinding(native)).toBeUndefined()
      release.resolve()
      await waiting
      expect(host.submittedSessionIds).toEqual([prior])
      expect(h.sentReplies.map(r => r.replyToMessageId)).toEqual(['om_initial', 'om_reset'])
      expect(store.getBinding(h.root)).toBeUndefined()
      expect(store.getBinding(native)).toBeUndefined()
      expect(store.listPendingTurns()).toEqual([])
      expect(manager.inbound.getActiveCount()).toBe(0)
    } finally {
      release.resolve()
      await waiting
      await manager.stop()
      store.close()
    }
  })

  function openBlockedThread(phase: string) {
    const dir = makeTempDir()
    const entered = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    let paused = false
    const pause = (id: string) => {
      if (paused) return
      paused = true
      entered.resolve(id)
      return release.promise
    }
    const h = openManagedThread(dir, { beforeAcquire: async (step, id) => { if (step === phase) await pause(id) } })
    const { store, botId, chatId, root, native } = h
    store.upsertBot({ ...store.getBot(botId)!, receivedReactionEmoji: 'NONE', router: { enabled: false } })
    if (phase !== 'create') {
      store.upsertBinding({
        botId, chatId, larkAppId: 'cli_res_1', chatType: 'group', trigger: 'mention',
        sessionId: 'prior', routeKey: root, aliasRouteKeys: [native], workspaceName: 'ws',
        workingDir: dir, agentPreset: 'standard', createdAtMs: Date.now(), lastActivityMs: Date.now(),
      }, 'om_prior')
    }
    if (phase === 'profile') h.raw.resolveUserSummary.mockImplementationOnce(async () => {
      await pause('prior')
      return { openId: 'ou_sam', name: 'Sam' }
    })
    return { ...h, entered: entered.promise, release: release.resolve }
  }

  it.each([
    ['create', 'intact'], ['create', 'other-topic'], ['create', 'takeover'], ['create', 'takeover-reset'],
    ['create', 'takeover-reset-queued'], ['create', 'takeover-reset-fresh'],
    ['profile', 'intact'], ['profile', 'reset'], ['profile', 'reset-fresh'],
    ['profile', 'takeover-reset'], ['profile', 'takeover-reset-fresh'],
    ['resume', 'intact'], ['resume', 'reset'], ['resume', 'reset-fresh'], ['resume', 'reset-queued'],
  ])('keeps in-flight input scoped to the original thread while awaiting %s (%s)', async (phase, change) => {
    const h = openBlockedThread(phase)
    const { store, host, manager, root, native, topic, send } = h
    const pending = [send('om_before', phase === 'create' ? { ...h.mention, text: '@_bot 旧任务' } : { text: '旧任务' })]
    try {
      const prior = await h.entered
      if (change.endsWith('queued')) {
        pending.push(send('om_queued', { text: '旧任务补充' }))
        await vi.waitFor(() => expect(store.listPendingTurns().map(t => t.messageId)).toContain('om_queued'))
      }
      if (change === 'other-topic') {
        await h.remind('om_other', { rootId: 'om_other', threadId: 'omt_other' })
        expect(store.getBinding('cli_res_1:oc_team_res:omt_other')?.sessionId).toBe('reminder')
      }
      if (change.startsWith('takeover')) {
        await h.remind(phase === 'create' ? topic.rootId : 'om_child')
        expect(store.getBinding(native)?.sessionId).toBe('reminder')
      }
      if (change.includes('reset')) {
        await send('om_reset', { text: '/new' })
        expect(h.sentReplies.at(-1)?.text).toContain('已归档当前会话')
        expect(store.getBinding(native)).toBeUndefined()
        expect(store.getBinding(root)).toBeUndefined()
      }
      const fresh = change.endsWith('fresh')
      if (fresh) {
        const next = send('om_fresh', { ...h.mention, text: '@_bot 全新请求' })
        pending.push(next)
        await vi.waitFor(() => expect(h.sentReplies.at(-1)?.replyToMessageId).toBe('om_fresh'))
        await next
      }
      h.release()
      await Promise.all(pending)
      const kept = change === 'intact' || change === 'other-topic'
      const owner = fresh ? store.getBinding(native)?.sessionId :
        kept ? prior : change === 'takeover' ? 'reminder' : undefined
      if (fresh) {
        expect(owner).toBeTruthy()
        expect([prior, 'reminder']).not.toContain(owner)
      }
      expect(store.getBinding(root)?.sessionId).toBe(owner)
      expect(store.getBinding(native)?.sessionId).toBe(owner)
      expect(host.submittedSessionIds).toEqual(kept || fresh ? [owner] : [])
      if (!kept) expect(host.submittedWorkerPrompts.join('\n')).not.toContain('旧任务')
      expect(store.listPendingTurns()).toHaveLength(0)
      expect(h.sentReplies.filter(r => r.replyToMessageId !== 'om_reset').map(r => r.replyToMessageId))
        .toEqual(kept ? ['om_before'] : fresh ? ['om_fresh'] : [])
      await send('om_probe', { rootId: undefined })
      expect(host.submittedSessionIds.slice(kept || fresh ? 1 : 0)).toEqual(owner ? [owner] : [])
      expect(store.listPendingTurns()).toEqual([])
      expect(manager.inbound.getActiveCount()).toBe(0)
    } finally {
      h.release()
      await Promise.allSettled(pending)
      await manager.stop()
      store.close()
    }
  })

  it.each([
    ['before', 'takeover'], ['before', 'reset'],
    ['inspect', 'takeover'], ['inspect', 'reset'], ['inspect', 'other-topic'],
  ])('rechecks persisted thread ownership on cold recovery: %s (%s)', async (phase, change) => {
    const dir = makeTempDir()
    const first = openManagedThread(dir, { manualTurnControl: true })
    const original = first.send('om_interrupted', first.mention)
    try {
      await vi.waitFor(() => expect(first.host.pendingTurnCount()).toBe(1))
    } finally {
      await first.manager.stop()
      first.host.resolveNextTurn('清理')
      await original
      first.store.close()
    }

    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h = openManagedThread(dir, {
      beforeRead: () => {
        entered.resolve()
        return release.promise
      },
    })
    const { manager, store, root, native, topic } = h
    const recover = async () => {
      await manager.recoverStalePendingTurns()
      await manager.inbound.waitForRecoveries()
    }
    let replay: Promise<void> | undefined
    try {
      const prior = store.getBinding(root)!.sessionId
      expect(store.listPendingTurns()).toMatchObject([{ messageId: 'om_interrupted', sessionId: prior }])
      if (phase === 'inspect') {
        replay = recover()
        await entered.promise
      }
      const other = change === 'other-topic'
      const destination = other ? { rootId: 'om_other', threadId: 'omt_other' } : topic
      await h.remind(destination.rootId, destination)
      expect(store.getBinding(`cli_res_1:oc_team_res:${destination.threadId}`)?.sessionId).toBe('reminder')
      if (change === 'reset') {
        await h.send('om_reset', { text: '/new' })
        expect(h.sentReplies.at(-1)?.text).toContain('已归档当前会话')
      }
      release.resolve()
      await (replay ?? recover())
      const owner = other ? prior : change === 'reset' ? undefined : 'reminder'
      expect(store.getBinding(root)?.sessionId).toBe(owner)
      expect(store.getBinding(native)?.sessionId).toBe(owner)
      expect(h.host.submittedSessionIds).toEqual(other ? [prior] : [])
      expect(h.sentReplies.filter(r => r.replyToMessageId !== 'om_reset').map(r => r.replyToMessageId))
        .toEqual(other ? ['om_interrupted'] : [])
      expect(store.listPendingTurns()).toHaveLength(0)
      expect(manager.inbound.getActiveCount()).toBe(0)
      expect(store.listEvents(100).filter(event => event.kind === 'error')).toEqual([])
    } finally {
      release.resolve()
      await replay
      await manager.stop()
      store.close()
    }
  })

  it.each([
    { multiple: false, delivered: true },
    { multiple: true, delivered: false },
    { multiple: true, delivered: true },
  ])('limits schedule takeover to a confirmed multi-bot topic ($multiple, $delivered)', async ({ multiple, delivered }) => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    if (multiple) seedMultiBotGroup(store, dir)
    else seedBotAndGroup(store, dir)
    const manager = new LarkBridgeManager(createFakeHostContext().ctx, {
      dataDir: dir, publicBaseUrl: 'http://127.0.0.1:3880', idleSweepIntervalMs: 0,
      maxAuditEvents: 100, autoInstallCliAndSkill: false, enableInstanceLock: false,
    }, store)
    const botId = 'bot-res'
    const chatId = 'oc_team_res'
    const root = 'cli_res_1:oc_team_res:om_root'
    const native = 'cli_res_1:oc_team_res:omt_native'
    try {
      const binding = {
        botId, chatId, larkAppId: 'cli_res_1', chatType: 'group' as const, trigger: 'mention',
        sessionId: 'prior', workspaceName: 'ws', workingDir: dir, agentPreset: 'standard',
        createdAtMs: Date.now(), lastActivityMs: Date.now(),
      }
      store.upsertBinding({ ...binding, routeKey: root, aliasRouteKeys: [native] }, 'om_first')
      store.upsertBinding({
        ...binding, routeKey: 'cli_res_1:oc_team_res:om_other', sessionId: 'other',
        aliasRouteKeys: ['cli_res_1:oc_team_res:omt_other'],
      }, 'om_second')
      const { transport, raw } = createFakeTransport()
      manager.connections.transports.set(botId, { config: store.getBot(botId)!, transport })
      raw.sendReply.mockResolvedValueOnce({
        messageId: delivered ? 'om_schedule' : '', rootId: 'om_root', threadId: 'omt_native',
      })
      await manager.facade.sendScheduleMessage({
        botId, chatId, sessionId: 'scheduled', scheduleTitle: '跟进', markdown: '完成',
        deliveryMode: 'thread', replyToMessageId: 'om_child', isError: false,
      })
      expect(store.getBinding(root)?.sessionId).toBe(multiple && delivered ? undefined : 'prior')
      expect(store.getBinding(native)?.sessionId).toBe(delivered ? 'scheduled' : 'prior')
      expect(store.getBinding('cli_res_1:oc_team_res:omt_other')?.sessionId).toBe('other')
      expect(store.getManagedSession('prior')).toBeDefined()
    } finally {
      await manager.stop()
      store.close()
    }
  })

  it('backfills recent Feishu chat messages on cold start when triage context bucket is empty and avoids duplicate self-message', async () => {
    const dir = makeTempDir()
    const workDir = makeTempDir('dsh-lark-wd-')
    const store = new LarkBridgeStore(dir)
    seedBotAndGroup(store, workDir)

    const now = Date.now()
    const host = createFakeHostContext({
      triageStream: () => makeToolCallStream({ action: 'silent', reason: '外部文档链接，静默' }),
    })
    const manager = new LarkBridgeManager(
      host.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    const { transport, raw } = createFakeTransport({
      listMessages: async () => [
        {
          messageId: 'om_hist_1',
          chatId: 'oc_team_res',
          senderOpenId: 'ou_sam',
          senderName: 'Sam',
          senderType: 'user',
          msgType: 'text',
          text: '刚同步了团队架构图',
          createTimeMs: now - 120_000,
          resources: [],
        },
        {
          messageId: 'om_hist_2',
          chatId: 'oc_team_res',
          senderOpenId: 'ou_bot_res',
          senderType: 'bot',
          msgType: 'text',
          text: '收到，已记录',
          createTimeMs: now - 60_000,
          resources: [],
        },
        {
          messageId: 'om_current_1',
          chatId: 'oc_team_res',
          senderOpenId: 'ou_alex',
          senderName: 'Alex',
          senderType: 'user',
          msgType: 'text',
          text: 'https://docs.example.com/waf',
          createTimeMs: now,
          resources: [],
        },
      ],
    })
    manager.connections.transports.set('bot-res', { config: store.getBot('bot-res')!, transport })

    await manager.inbound.handleInbound(
      'bot-res',
      transport,
      makeMsg({
        messageId: 'om_current_1',
        text: 'https://docs.example.com/waf',
        createTimeMs: now,
      }),
    )

    expect(raw.listMessages).toHaveBeenCalledTimes(1)
    expect(host.triagePrompts[0]).toContain('<recent_context>')
    expect(host.triagePrompts[0]).toContain('- [Sam] 刚同步了团队架构图')
    expect(host.triagePrompts[0]).toContain('- [智能体] 收到，已记录')
    // Current message must NOT be duplicated inside <recent_context>.
    const recentSection = host.triagePrompts[0]!.split('<incoming_message>')[0]!
    expect(recentSection).not.toContain('https://docs.example.com/waf')

    // Second message in the same chat hits local cache without calling Feishu listMessages again.
    await manager.inbound.handleInbound(
      'bot-res',
      transport,
      makeMsg({
        messageId: 'om_current_2',
        text: '还有一篇参考文档',
        createTimeMs: now + 5_000,
      }),
    )
    expect(raw.listMessages).toHaveBeenCalledTimes(1)
    expect(host.triagePrompts[1]).toContain('https://docs.example.com/waf')

    await manager.stop()
    store.close()
  })

  it('enforces lifecycle drain auth boundary, pauses inbound intake while waiting for active turns, and supports InstanceLock smooth handoff', async () => {
    const dir = makeTempDir()
    const workDir = makeTempDir('dsh-lark-wd-')
    const store = new LarkBridgeStore(dir)
    seedBotAndGroup(store, workDir)

    const host = createFakeHostContext({ manualTurnControl: true })
    const manager = new LarkBridgeManager(
      host.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    const { transport, raw, sentReplies } = createFakeTransport()
    manager.connections.transports.set('bot-res', { config: store.getBot('bot-res')!, transport })

    // 1. Agent CLI Bearer token cannot drain or resume-intake (403), only read status.
    const cliStatus = await dispatchLarkApiRequest(host.ctx, manager, {
      method: 'GET',
      path: '/api/workmate/lifecycle/status',
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliStatus.status).toBe(200)

    const cliDrain = await dispatchLarkApiRequest(host.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/lifecycle/drain',
      body: { reason: 'unauthorized_attempt' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(cliDrain.status).toBe(403)
    expect((cliDrain.payload as { code?: string }).code).toBe('admin_cli_session_required')

    // 2. Start an in-flight turn, then initiate operator drain with wait=true.
    const turnPromise = manager.inbound.handleInbound(
      'bot-res',
      transport,
      makeMsg({
        messageId: 'om_drain_active',
        text: '@_bot 正在处理长任务',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
      }),
    )
    await vi.waitFor(() => expect(host.pendingTurnCount()).toBe(1))

    const drainResPromise = dispatchLarkApiRequest(host.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/lifecycle/drain',
      body: { wait: true, timeoutMs: 5000, reason: 'planned_upgrade' },
      isCliAuthenticated: true,
      isOperatorAuthenticated: true,
      principalKind: 'operator',
    })

    await vi.waitFor(() => expect(raw.pauseInbound).toHaveBeenCalledTimes(1))
    expect(manager.getLifecycleStatus().draining).toBe(true)

    // New inbound messages arriving during drain are ignored without starting new work.
    await manager.inbound.handleInbound(
      'bot-res',
      transport,
      makeMsg({
        messageId: 'om_drain_rejected',
        text: '@_bot 排空期间新消息',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
      }),
    )
    expect(host.pendingTurnCount()).toBe(1)

    // Complete the in-flight turn -> reply delivers cleanly via REST and waitForDrain resolves.
    host.resolveNextTurn('排空前已完整处理完毕')
    await turnPromise
    const drainRes = await drainResPromise
    expect(drainRes.status).toBe(200)
    expect((drainRes.payload as { drained?: boolean }).drained).toBe(true)
    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]?.text).toContain('排空前已完整处理完毕')

    // 3. Resume intake clears draining state.
    const resumeRes = await dispatchLarkApiRequest(host.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/lifecycle/resume-intake',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(resumeRes.status).toBe(200)
    expect((resumeRes.payload as { draining?: boolean }).draining).toBe(false)

    // 4. InstanceLock.acquireAsync waits smoothly for a same-host predecessor releasing bridge.lock,
    //    while failing immediately on cross-host conflict.
    const lockDir = makeTempDir('dsh-lark-lock-')
    const aliveOtherPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1
    const lockFile = join(lockDir, INSTANCE_LOCK_FILENAME)
    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: aliveOtherPid,
        host: hostname(),
        instanceId: 'old-proc',
        startedAtMs: Date.now() - 2_000,
        heartbeatAtMs: Date.now(),
        mode: 'bridge',
      }),
      'utf8',
    )
    const releaseTimer = setTimeout(() => rmSync(lockFile, { force: true }), 120)
    try {
      const nextLock = new InstanceLock(lockDir, 'bridge')
      const status = await nextLock.acquireAsync({ waitMs: 2_000, pollMs: 30 })
      expect(status.held).toBe(true)
      nextLock.release()
    } finally {
      clearTimeout(releaseTimer)
    }

    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: aliveOtherPid,
        host: 'other-host.example.com',
        instanceId: 'remote-proc',
        startedAtMs: Date.now() - 2_000,
        heartbeatAtMs: Date.now(),
        mode: 'bridge',
      }),
      'utf8',
    )
    const remoteLock = new InstanceLock(lockDir, 'bridge')
    const t0 = Date.now()
    await expect(remoteLock.acquireAsync({ waitMs: 5_000, pollMs: 50 })).rejects.toThrow(
      InstanceLockConflictError,
    )
    expect(Date.now() - t0).toBeLessThan(500)

    await manager.stop()
    store.close()
  })

  it('delivers already-completed persisted turn without re-running agent, and enforces retry cap + 15-min age window', async () => {
    const dir = makeTempDir()
    const workDir = makeTempDir('dsh-lark-wd-')
    const store = new LarkBridgeStore(dir)
    seedBotAndGroup(store, workDir)

    const now = Date.now()
    const persistedEventsBySession = new Map<string, readonly SessionEvent[]>([
      [
        'session-finished-before-send',
        [
          { type: 'turn/start', seq: 0, time: now - 5_000, data: { turn: 1 } },
          {
            type: 'user/message',
            seq: 1,
            time: now - 5_000,
            data: {
              content: [{ type: 'text', text: '<lark_context message_id="om_already_done" />\n查下构建' }],
            },
          },
          {
            type: 'assistant/message',
            seq: 2,
            time: now - 2_000,
            data: {
              turn: 1,
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: '构建已通过，共 42 项单测全绿。' }],
              },
            },
          },
          {
            type: 'turn/end',
            seq: 3,
            time: now - 2_000,
            data: { turn: 1, reason: { kind: 'completed' } },
          },
        ] as unknown as SessionEvent[],
      ],
    ])

    // Case A: Turn actually completed right before process exit -> deliver final reply directly, 0 agent runs.
    store.upsertPendingTurn({
      id: 'pt-completed',
      botId: 'bot-res',
      chatId: 'oc_team_res',
      messageId: 'om_already_done',
      routeKey: 'cli_res_1:oc_team_res:om_already_done',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_done_1',
      sessionId: 'session-finished-before-send',
      startedAtMs: now - 6_000,
      status: 'interrupted',
      inboundMsg: makeMsg({
        messageId: 'om_already_done',
        text: '@_bot 查下构建',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
      }),
    })

    // Case B: Poison-pill retry cap reached (`recoveryAttempts: 1`) -> clean up & notify instead of looping.
    store.upsertPendingTurn({
      id: 'pt-poison',
      botId: 'bot-res',
      chatId: 'oc_team_res',
      messageId: 'om_poison_1',
      routeKey: 'cli_res_1:oc_team_res:om_poison_1',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_poison_1',
      startedAtMs: now - 10_000,
      status: 'interrupted',
      recoveryAttempts: 1,
      inboundMsg: makeMsg({
        messageId: 'om_poison_1',
        text: '@_bot 毒丸消息',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
      }),
    })

    // Case C: Expired recovery window (> 15 min old) -> clean up & notify, do not zombie-replay.
    store.upsertPendingTurn({
      id: 'pt-expired',
      botId: 'bot-res',
      chatId: 'oc_team_res',
      messageId: 'om_expired_1',
      routeKey: 'cli_res_1:oc_team_res:om_expired_1',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_expired_1',
      startedAtMs: now - MAX_AUTO_RESUME_AGE_MS - 60_000,
      status: 'interrupted',
      recoveryAttempts: 0,
      inboundMsg: makeMsg({
        messageId: 'om_expired_1',
        text: '@_bot 过旧消息',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
      }),
    })

    const host = createFakeHostContext({ persistedEventsBySession })
    const manager = new LarkBridgeManager(
      host.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    const { transport, sentReplies, removedReactions } = createFakeTransport()
    manager.connections.transports.set('bot-res', { config: store.getBot('bot-res')!, transport })

    const count = await manager.recoverStalePendingTurns(undefined, now)
    await manager.inbound.waitForRecoveries()

    expect(count).toBe(3)
    expect(store.listPendingTurns()).toHaveLength(0)
    // Zero new agent turns invoked for all 3 cases!
    expect(host.submittedWorkerPrompts).toHaveLength(0)
    // Only the delivered final reply is DONE. All three temporary reactions are retired.
    expect(store.topicRepo.getTopic('oc_team_res', 'om_already_done')).toMatchObject({
      status: 'done', statusReason: 'auto_done', statusReactionEmoji: 'DONE', statusReactionId: 'react_1',
    })
    expect(removedReactions).toHaveLength(3)
    expect(removedReactions).toEqual(
      expect.arrayContaining([
        { messageId: 'om_poison_1', reactionId: 'react_poison_1' },
        { messageId: 'om_expired_1', reactionId: 'react_expired_1' },
      ]),
    )
    expect(removedReactions).toContainEqual({
      messageId: 'om_already_done',
      reactionId: 'react_done_1',
    })
    const doneReply = sentReplies.find((r) => r.replyToMessageId === 'om_already_done')
    expect(doneReply?.text).toContain('构建已通过，共 42 项单测全绿。')
    const poisonReply = sentReplies.find((r) => r.replyToMessageId === 'om_poison_1')
    expect(poisonReply?.text).toContain('服务重启中断')
    const expiredReply = sentReplies.find((r) => r.replyToMessageId === 'om_expired_1')
    expect(expiredReply?.text).toContain('服务重启中断')

    await manager.stop()
    store.close()
  })

  it('preserves and auto-resumes a long-running (>15m) active turn across graceful shutdown and consecutive reloads', async () => {
    const dir = makeTempDir()
    const workDir = makeTempDir('dsh-lark-wd-')
    const store1 = new LarkBridgeStore(dir)
    seedBotAndGroup(store1, workDir)

    const host1 = createFakeHostContext({ manualTurnControl: true })
    const manager1 = new LarkBridgeManager(
      host1.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store1,
    )
    const { transport: t1, sentReplies: sentReplies1 } = createFakeTransport()
    manager1.connections.transports.set('bot-res', { config: store1.getBot('bot-res')!, transport: t1 })

    const msg = makeMsg({
      messageId: 'om_long_20m',
      text: '@_bot 执行长耗时研发任务',
      mentions: [{ key: '@_bot', openId: 'ou_bot_res', name: 'ResBot' }],
    })
    const turnPromise = manager1.inbound.handleInbound('bot-res', t1, msg)
    await vi.waitFor(() => expect(host1.pendingTurnCount()).toBe(1))

    // Backdate startedAtMs by 20 minutes (> 15m MAX_AUTO_RESUME_AGE_MS) to simulate a long-running turn.
    const activeMap = (
      manager1.inbound as unknown as {
        activeTurns: Map<string, { startedAtMs: number; lastActivityAtMs: number }>
      }
    ).activeTurns
    const activeTurn = [...activeMap.values()][0]!
    const twentyMinAgo = Date.now() - 20 * 60_000
    activeTurn.startedAtMs = twentyMinAgo
    activeTurn.lastActivityAtMs = Date.now() - 5_000

    const lifecycle = manager1.getLifecycleStatus()
    expect(lifecycle.activeTurns).toHaveLength(1)
    expect(lifecycle.activeTurns[0]?.willAutoResume).toBe(true)
    expect(lifecycle.activeTurns[0]?.idleSec).toBeGreaterThanOrEqual(4)
    expect(lifecycle.activeTurns[0]?.lastActivityAtMs).toBeGreaterThan(twentyMinAgo)

    // Graceful shutdown must persist the >15m active turn instead of discarding it as expired.
    await manager1.stop()
    await turnPromise
    expect(sentReplies1).toHaveLength(0)

    const persisted = store1.listPendingTurns()
    expect(persisted).toHaveLength(1)
    expect(persisted[0]?.status).toBe('interrupted')
    expect(persisted[0]?.interruptKind).toBe('graceful_shutdown')
    expect(persisted[0]?.interruptedAtMs).toBeTypeOf('number')
    store1.close()

    // Restart #1: 10 seconds after shutdown -> auto-resumes using downtime window, increments graceful budget only.
    const store2 = new LarkBridgeStore(dir)
    const host2 = createFakeHostContext({ manualTurnControl: true })
    const manager2 = new LarkBridgeManager(
      host2.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store2,
    )
    const { transport: t2, sentReplies: sentReplies2 } = createFakeTransport()
    manager2.connections.transports.set('bot-res', { config: store2.getBot('bot-res')!, transport: t2 })

    const recovered1 = await manager2.recoverStalePendingTurns(undefined, Date.now() + 10_000)
    expect(recovered1).toBe(1)
    await vi.waitFor(() => expect(host2.pendingTurnCount()).toBe(1))
    expect(host2.submittedWorkerPrompts[0]).toContain('<restart_recovery attempt="1"')

    // Restart #2 (consecutive deploy while still running): must still preserve & auto-resume!
    await manager2.stop()
    await manager2.inbound.waitForRecoveries()
    expect(sentReplies2).toHaveLength(0)
    const persistedAfterSecondStop = store2.listPendingTurns()
    expect(persistedAfterSecondStop).toHaveLength(1)
    expect(persistedAfterSecondStop[0]?.gracefulRecoveryAttempts).toBe(1)
    expect(persistedAfterSecondStop[0]?.recoveryAttempts ?? 0).toBe(0)
    store2.close()

    const store3 = new LarkBridgeStore(dir)
    const host3 = createFakeHostContext({
      workerReply: () => '历经两次优雅重启后顺利交付最终结果',
    })
    const manager3 = new LarkBridgeManager(
      host3.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store3,
    )
    const { transport: t3, sentReplies: sentReplies3 } = createFakeTransport()
    manager3.connections.transports.set('bot-res', { config: store3.getBot('bot-res')!, transport: t3 })

    const recovered2 = await manager3.recoverStalePendingTurns(undefined, Date.now() + 20_000)
    await manager3.inbound.waitForRecoveries()
    expect(recovered2).toBe(1)
    expect(host3.submittedWorkerPrompts[0]).toContain('<restart_recovery attempt="2"')
    expect(sentReplies3).toHaveLength(1)
    expect(sentReplies3[0]?.text).toContain('历经两次优雅重启后顺利交付最终结果')
    expect(store3.listPendingTurns()).toHaveLength(0)

    await manager3.stop()
    store3.close()
  })

  it('enforces downtime window, graceful attempt cap, and absolute age safety cap in canAutoResumePendingTurn', () => {
    const now = Date.now()
    const baseMsg = makeMsg({ messageId: 'om_policy_1' })

    // Long turn (45 min old) interrupted 30 seconds ago -> eligible at both shutdown and startup.
    expect(
      canAutoResumePendingTurn(
        {
          inboundMsg: baseMsg,
          startedAtMs: now - 45 * 60_000,
          interruptedAtMs: now - 30_000,
          interruptKind: 'graceful_shutdown',
          gracefulRecoveryAttempts: MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS - 1,
          recoveryAttempts: 0,
        },
        now,
        { phase: 'startup' },
      ),
    ).toBe(true)

    // Downtime exceeded 15 minutes since interruption -> rejected at startup.
    expect(
      canAutoResumePendingTurn(
        {
          inboundMsg: baseMsg,
          startedAtMs: now - 45 * 60_000,
          interruptedAtMs: now - MAX_AUTO_RESUME_AGE_MS - 1_000,
          interruptKind: 'graceful_shutdown',
          gracefulRecoveryAttempts: 0,
          recoveryAttempts: 0,
        },
        now,
        { phase: 'startup' },
      ),
    ).toBe(false)

    // Graceful retry cap reached -> rejected even at shutdown.
    expect(
      canAutoResumePendingTurn(
        {
          inboundMsg: baseMsg,
          startedAtMs: now - 5 * 60_000,
          interruptKind: 'graceful_shutdown',
          gracefulRecoveryAttempts: MAX_GRACEFUL_AUTO_RESUME_ATTEMPTS,
          recoveryAttempts: 0,
        },
        now,
        { phase: 'shutdown' },
      ),
    ).toBe(false)

    // Absolute safety age cap (> 6 hours) -> rejected even at shutdown.
    expect(
      canAutoResumePendingTurn(
        {
          inboundMsg: baseMsg,
          startedAtMs: now - MAX_AUTO_RESUME_TOTAL_AGE_MS - 1_000,
          gracefulRecoveryAttempts: 0,
          recoveryAttempts: 0,
        },
        now,
        { phase: 'shutdown' },
      ),
    ).toBe(false)
  })

  it('scans the tail window of persisted sessions exceeding 2000 events when checking turn completion', async () => {
    const now = Date.now()
    const longEvents: SessionEvent[] = []
    for (let i = 0; i < 2300; i += 1) {
      longEvents.push({
        type: 'assistant/message',
        seq: i,
        time: now - 60_000 + i,
        data: {
          turn: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: `history-${i}` }] },
        },
      } as unknown as SessionEvent)
    }
    longEvents.push(
      { type: 'turn/start', seq: 2300, time: now - 5_000, data: { turn: 99 } } as unknown as SessionEvent,
      {
        type: 'user/message',
        seq: 2301,
        time: now - 5_000,
        data: {
          content: [{ type: 'text', text: '<lark_context message_id="om_tail_done" />\n检查末尾回合' }],
        },
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        seq: 2302,
        time: now - 2_000,
        data: {
          turn: 99,
          message: { role: 'assistant', content: [{ type: 'text', text: '长会话末尾已完成回复' }] },
        },
      } as unknown as SessionEvent,
      {
        type: 'turn/end',
        seq: 2303,
        time: now - 2_000,
        data: { turn: 99, reason: { kind: 'completed' } },
      } as unknown as SessionEvent,
    )

    const persistedEventsBySession = new Map<string, readonly SessionEvent[]>([
      ['session-long-tail', longEvents],
    ])
    const host = createFakeHostContext({ persistedEventsBySession })
    const result = await inspectPersistedTurnCompletion(host.ctx, 'session-long-tail', 'om_tail_done')
    expect(result).toEqual({
      state: 'completed',
      replyText: '长会话末尾已完成回复',
      missedIntermediates: [],
      silencedByTool: false,
      turn: 99,
    })
  })

  it('silently skips recovered active-thread <no_reply/> turns while intercepting recovered @mention <no_reply/> turns with fallback', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const now = Date.now()

    store.upsertBot({
      id: 'bot-res-silent',
      name: 'ResSilentBot',
      larkAppId: 'cli_res_silent_1',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
    })
    store.upsertGroup({
      botId: 'bot-res-silent',
      chatId: 'oc_team_res_silent',
      chatName: '恢复静默测试群',
      enabled: true,
    })

    const persistedEventsBySession = new Map<string, readonly SessionEvent[]>([
      [
        'session-active-thread-silent',
        [
          { type: 'turn/start', seq: 1, time: now - 5_000, data: { turn: 2 } } as unknown as SessionEvent,
          {
            type: 'user/message',
            seq: 2,
            time: now - 5_000,
            data: {
              content: [
                { type: 'text', text: '<lark_context message_id="om_at_silent_done" />\n@Alex 这有道理吗' },
              ],
            },
          } as unknown as SessionEvent,
          {
            type: 'assistant/message',
            seq: 3,
            time: now - 2_000,
            data: {
              turn: 2,
              message: { role: 'assistant', content: [{ type: 'text', text: '<no_reply/>' }] },
            },
          } as unknown as SessionEvent,
          {
            type: 'turn/end',
            seq: 4,
            time: now - 2_000,
            data: { turn: 2, reason: { kind: 'completed' } },
          } as unknown as SessionEvent,
        ],
      ],
      [
        'session-mention-sentinel',
        [
          { type: 'turn/start', seq: 1, time: now - 5_000, data: { turn: 1 } } as unknown as SessionEvent,
          {
            type: 'user/message',
            seq: 2,
            time: now - 5_000,
            data: {
              content: [
                { type: 'text', text: '<lark_context message_id="om_mention_sentinel_done" />\n帮我查天气' },
              ],
            },
          } as unknown as SessionEvent,
          {
            type: 'assistant/message',
            seq: 3,
            time: now - 2_000,
            data: {
              turn: 1,
              message: { role: 'assistant', content: [{ type: 'text', text: '<no_reply/>' }] },
            },
          } as unknown as SessionEvent,
          {
            type: 'turn/end',
            seq: 4,
            time: now - 2_000,
            data: { turn: 1, reason: { kind: 'completed' } },
          } as unknown as SessionEvent,
        ],
      ],
    ])

    // 1. Unmentioned active-thread follow-up (mention-rooted, so allowSilentEmptyReply=false) completed with <no_reply/>
    store.upsertPendingTurn({
      id: 'pt-at-silent',
      botId: 'bot-res-silent',
      chatId: 'oc_team_res_silent',
      messageId: 'om_at_silent_done',
      routeKey: 'cli_res_silent_1:oc_team_res_silent:om_root_at',
      replyMode: 'new-topic',
      trigger: 'active-thread',
      allowSilentEmptyReply: false,
      reactionId: 'react_at_1',
      sessionId: 'session-active-thread-silent',
      startedAtMs: now - 6_000,
      status: 'interrupted',
      inboundMsg: makeMsg({
        botId: 'bot-res-silent',
        larkAppId: 'cli_res_silent_1',
        botOpenId: 'ou_bot_res_silent',
        chatId: 'oc_team_res_silent',
        messageId: 'om_at_silent_done',
        rootId: 'om_root_at',
        threadId: 'omt_at_1',
        text: '@_user_2 这有道理吗',
        mentions: [{ key: '@_user_2', openId: 'ou_peer_1', name: 'Alex' }],
      }),
    })

    // 2. Explicit @mention completed with <no_reply/> -> must intercept with fallback, NOT "（已完成，无文本输出）"
    store.upsertPendingTurn({
      id: 'pt-mention-sentinel',
      botId: 'bot-res-silent',
      chatId: 'oc_team_res_silent',
      messageId: 'om_mention_sentinel_done',
      routeKey: 'cli_res_silent_1:oc_team_res_silent:om_mention_sentinel_done',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_mention_1',
      sessionId: 'session-mention-sentinel',
      startedAtMs: now - 6_000,
      status: 'interrupted',
      inboundMsg: makeMsg({
        botId: 'bot-res-silent',
        larkAppId: 'cli_res_silent_1',
        botOpenId: 'ou_bot_res_silent',
        chatId: 'oc_team_res_silent',
        messageId: 'om_mention_sentinel_done',
        text: '@_bot 帮我查天气',
        mentions: [{ key: '@_bot', openId: 'ou_bot_res_silent', name: 'ResSilentBot' }],
      }),
    })

    const host = createFakeHostContext({ persistedEventsBySession })
    const manager = new LarkBridgeManager(
      host.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 100,
        autoInstallCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )
    const { transport, sentReplies, removedReactions } = createFakeTransport()
    manager.connections.transports.set('bot-res-silent', {
      config: store.getBot('bot-res-silent')!,
      transport,
    })

    const count = await manager.recoverStalePendingTurns(undefined, now)
    expect(count).toBe(2)
    // Neither silence nor an intercepted sentinel fallback is a successful final answer.
    expect(removedReactions).toEqual([
      { messageId: 'om_at_silent_done', reactionId: 'react_at_1' },
      { messageId: 'om_mention_sentinel_done', reactionId: 'react_mention_1' },
    ])
    expect(
      store.topicRepo.getTopic('oc_team_res_silent', 'om_mention_sentinel_done')?.statusReactionId,
    ).toBeUndefined()
    // Active-thread turn stayed completely silent; only @mention turn received fallback reply.
    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]?.replyToMessageId).toBe('om_mention_sentinel_done')
    expect(sentReplies[0]?.text).toBe('抱歉，当前消息不在我的职责范围内或暂无法直接回复。')
    expect(store.listEvents(20).some((e) => e.kind === 'silent_skip')).toBe(true)
    expect(
      store.listEvents(20).some((e) => e.summary.includes('已拦截非静默轮次的 <no_reply/>')),
    ).toBe(true)

    await manager.stop()
    store.close()
  })
})
