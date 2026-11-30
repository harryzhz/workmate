import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { SessionTitleGuard } from '../src/session-title-guard.js'
import { LarkBridgeStore } from '../src/store.js'
import { WorkspaceGrouping } from '../src/workspace-grouping.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-lark-phasec-'): string {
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

function createMockRuntimeCtx() {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const agents = new Map<string, { session: Session; followup: (msg: unknown) => void }>()
  const disposedSessions: string[] = []
  const archivedSessions: string[] = []
  let releaseTurn: ((replyText: string) => void) | undefined
  let onTurnStarted: ((sessionId: string) => void) | undefined

  const emit = (session: Session, event: SessionEvent) => {
    for (const fn of [...listeners]) fn(session, event)
  }

  let turnSeq = 0
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: (key: string) => {
      if (key === 'workspaces') {
        return {
          list: () => [],
          create: () => ({ id: 'ws-1', name: 'demo', cwd: '/tmp', sessionIds: [] }),
          addSession: vi.fn(),
          archiveSession: (sid: string) => {
            archivedSessions.push(sid)
            return true
          },
          getArchivedSessionIds: () => archivedSessions,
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
      listProviders: () => [{ id: 'mock', name: 'Mock' }],
      listModels: async () => [{ id: 'mock-model', name: 'Mock Model' }],
    },
    sessions: {
      get: (id: string) => agents.get(id)?.session,
    },
    agents: {
      listPresets: () => [{ id: 'standard', name: 'Standard', defaultModel: 'mock-model' }],
      get: (id: string) => agents.get(id),
      create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
        const session = {
          id: opts.sessionId,
          header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
          snapshotEvents: () => [],
        } as unknown as Session
        const agent = {
          session,
          followup: (userMsg: { id?: string }) => {
            const turn = ++turnSeq
            emit(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
            emit(session, {
              type: 'user/message',
              data: { id: userMsg.id, turn },
            } as unknown as SessionEvent)
            onTurnStarted?.(opts.sessionId)
            releaseTurn = (replyText: string) => {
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
          },
        }
        agents.set(opts.sessionId, agent)
        return {
          agent,
          dispose: async () => {
            disposedSessions.push(opts.sessionId)
            agents.delete(opts.sessionId)
          },
        }
      },
      resume: async () => {
        throw new Error('resume not expected')
      },
    },
  } as unknown as Context

  return {
    ctx,
    disposedSessions,
    archivedSessions,
    setOnTurnStarted: (cb: (sessionId: string) => void) => {
      onTurnStarted = cb
    },
    finishCurrentTurn: (replyText: string) => {
      const fn = releaseTurn
      releaseTurn = undefined
      if (!fn) throw new Error('no turn waiting to finish')
      fn(replyText)
    },
  }
}

describe('SessionActor invariants, structured silence control & SessionTitleGuard isolation', () => {
  it('enforces SessionActor state machine: blocks idle sweep during running turn and archives cleanly once idle', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMockRuntimeCtx()
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-actor',
      name: 'ActorBot',
      larkAppId: 'cli_actor_1',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      groupAccessMode: 'all_joined',
      idleCloseMinutes: 1,
      receivedReactionEmoji: 'NONE',
    })

    const sentReplies: unknown[] = []
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_actor', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply: vi.fn().mockImplementation(async (opts) => {
        sentReplies.push(opts)
        return { messageId: 'om_reply_actor_1' }
      }),
    } as unknown as LarkBotTransport

    let activeSessionId = ''
    const turnEntered = new Promise<void>((resolve) => {
      runtime.setOnTurnStarted((sid) => {
        activeSessionId = sid
        resolve()
      })
    })

    const msg: InboundLarkMessage = {
      botId: 'bot-actor',
      larkAppId: 'cli_actor_1',
      botOpenId: 'ou_bot_actor',
      messageId: 'om_in_actor_1',
      chatId: 'oc_actor_chat',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@ActorBot run long task',
      rawContent: '{"text":"@ActorBot run long task"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_actor', name: 'ActorBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    const turnPromise = manager.inbound.handleInbound('bot-actor', fakeTransport, msg)
    await turnEntered

    // While running, actor state must be 'running' and sweepIdleBindings MUST NOT archive it even far in the future.
    expect(manager.sessions.getActorState(activeSessionId)).toBe('running')
    const sweptDuringRun = await manager.sweepIdleBindings(Date.now() + 10 * 60_000)
    expect(sweptDuringRun).toBe(0)
    expect(runtime.disposedSessions).toEqual([])
    expect(store.listBindings()).toHaveLength(1)

    // Complete turn -> actor transitions to 'idle', now sweepIdleBindings archives it cleanly.
    runtime.finishCurrentTurn('任务已完成')
    await turnPromise

    expect(sentReplies).toHaveLength(1)
    expect(manager.sessions.getActorState(activeSessionId)).toBe('idle')

    const sweptAfterIdle = await manager.sweepIdleBindings(Date.now() + 10 * 60_000)
    expect(sweptAfterIdle).toBe(1)
    expect(runtime.disposedSessions).toContain(activeSessionId)
    expect(store.listBindings()).toHaveLength(0)

    await manager.stop()
    store.close()
  })

  it('suppresses trailing assistant text unconditionally when `POST /agent/silence` is invoked during a listener turn', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMockRuntimeCtx()
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-silent',
      name: 'SilentBot',
      larkAppId: 'cli_silent_1',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-silent',
      chatId: 'oc_silent_chat',
      chatName: '旁听测试群',
      enabled: true,
      listener: {
        enabled: true,
        name: '工作日常',
        prompt: '无需回复时静默',
        allowSilentEmptyReply: true,
        sessionMode: 'per_message',
      },
    })

    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_should_not_send' })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_silent', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    let listenerSessionId = ''
    const turnEntered = new Promise<void>((resolve) => {
      runtime.setOnTurnStarted((sid) => {
        listenerSessionId = sid
        resolve()
      })
    })

    const msg: InboundLarkMessage = {
      botId: 'bot-silent',
      larkAppId: 'cli_silent_1',
      botOpenId: 'ou_bot_silent',
      messageId: 'om_in_silent_1',
      chatId: 'oc_silent_chat',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_2',
      senderType: 'user',
      text: '收到好的+1',
      rawContent: '{"text":"收到好的+1"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    const turnPromise = manager.inbound.handleInbound('bot-silent', fakeTransport, msg)
    await turnEntered

    // Agent calls `lark-bridge silence --reason "常规确认语"` via HTTP API.
    const silenceRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId: listenerSessionId, reason: '常规确认语，无需打扰' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(silenceRes.status).toBe(200)
    expect((silenceRes.payload as { silenced: boolean }).silenced).toBe(true)

    // Even if the model still emits explanatory prose at the end of the turn, NOTHING is sent to Feishu!
    runtime.finishCurrentTurn('好的，我已调用静默工具，本条消息不需要回复。')
    await turnPromise

    expect(sendReply).not.toHaveBeenCalled()
    const silentEvent = store.listEvents(10).find((e) => e.kind === 'silent_skip')
    expect(silentEvent?.summary).toContain('工具显式静默：常规确认语，无需打扰')
    expect(silentEvent?.traceId).toMatch(/^tr_[0-9a-f]{8}$/)

    await manager.stop()
    store.close()
  })

  it('allows explicit `POST /agent/silence` on unmentioned active-thread followups while still rejecting it on explicit @mention turns', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMockRuntimeCtx()
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-thread-silence',
      name: 'ThreadBot',
      larkAppId: 'cli_thread_1',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-thread-silence',
      chatId: 'oc_thread_chat',
      chatName: '研发话题群',
      enabled: true,
    })

    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_thread_reply_1' })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_thread', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    // 1. Explicit @mention turn must reject `lark-bridge silence`
    let sessionId = ''
    const mentionEntered = new Promise<void>((resolve) => {
      runtime.setOnTurnStarted((sid) => {
        sessionId = sid
        resolve()
      })
    })
    const mentionPromise = manager.inbound.handleInbound('bot-thread-silence', fakeTransport, {
      botId: 'bot-thread-silence',
      larkAppId: 'cli_thread_1',
      botOpenId: 'ou_bot_thread',
      messageId: 'om_root_mention',
      chatId: 'oc_thread_chat',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@ThreadBot 帮我看下架构',
      rawContent: '{"text":"@ThreadBot 帮我看下架构"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_thread', name: 'ThreadBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await mentionEntered

    const deniedRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '不应允许显式提及静默' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(deniedRes.status).toBe(200)
    expect((deniedRes.payload as { silenced: boolean }).silenced).toBe(false)

    runtime.finishCurrentTurn('架构分析已完成')
    await mentionPromise
    expect(sendReply).toHaveBeenCalledTimes(1)

    // 2. Subsequent unmentioned active-thread message CAN explicitly invoke `lark-bridge silence`
    const followupEntered = new Promise<void>((resolve) => {
      runtime.setOnTurnStarted(() => resolve())
    })
    const followupPromise = manager.inbound.handleInbound('bot-thread-silence', fakeTransport, {
      botId: 'bot-thread-silence',
      larkAppId: 'cli_thread_1',
      botOpenId: 'ou_bot_thread',
      messageId: 'om_thread_chatter',
      rootId: 'om_root_mention',
      threadId: 'omt_thread_1',
      chatId: 'oc_thread_chat',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_2',
      senderType: 'user',
      text: '收到，那我跟 Sam 线下对齐一下',
      rawContent: '{"text":"收到，那我跟 Sam 线下对齐一下"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await followupEntered

    const allowedRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '同事间旁白，无需插话' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(allowedRes.status).toBe(200)
    expect((allowedRes.payload as { silenced: boolean }).silenced).toBe(true)

    runtime.finishCurrentTurn('已静默跳过')
    await followupPromise
    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(store.listEvents(10).some((e) => e.kind === 'silent_skip')).toBe(true)

    await manager.stop()
    store.close()
  })

  it('silently skips <no_reply/> and empty replies on unmentioned active-thread followups while preserving fallback for coalesced @mention batches', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMockRuntimeCtx()
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-thread-sentinel',
      name: 'ThreadBot',
      larkAppId: 'cli_thread_sentinel_1',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        coalesceQueuedMessages: true,
        bypass: { senderTypes: ['user', 'bot'] },
      },
    })
    store.upsertGroup({
      botId: 'bot-thread-sentinel',
      chatId: 'oc_thread_sentinel',
      chatName: '研发话题群',
      enabled: true,
    })

    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_sentinel_reply_1', threadId: 'omt_sentinel_1', rootId: 'om_root_sentinel' })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_sentinel', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    // Turn 1: explicit @mention opens a mention-rooted thread session.
    let turnStartedResolve: (() => void) | undefined
    const waitNextTurn = () =>
      new Promise<void>((resolve) => {
        turnStartedResolve = resolve
      })
    runtime.setOnTurnStarted(() => {
      turnStartedResolve?.()
      turnStartedResolve = undefined
    })

    const t1Ready = waitNextTurn()
    const t1Promise = manager.inbound.handleInbound('bot-thread-sentinel', fakeTransport, {
      botId: 'bot-thread-sentinel',
      larkAppId: 'cli_thread_sentinel_1',
      botOpenId: 'ou_bot_sentinel',
      messageId: 'om_root_sentinel',
      chatId: 'oc_thread_sentinel',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@ThreadBot 总结下这篇文档的优化建议',
      rawContent: '{"text":"@ThreadBot 总结下这篇文档的优化建议"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_sentinel', name: 'ThreadBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await t1Ready
    runtime.finishCurrentTurn('已整理好优化建议')
    await t1Promise
    expect(sendReply).toHaveBeenCalledTimes(1)

    // Turn 2: unmentioned active-thread follow-up @mentioning a peer -> model emits `<no_reply/>`
    // Must silently skip without sending the "not in my scope" fallback and keep the thread session active.
    const t2Ready = waitNextTurn()
    const t2Promise = manager.inbound.handleInbound('bot-thread-sentinel', fakeTransport, {
      botId: 'bot-thread-sentinel',
      larkAppId: 'cli_thread_sentinel_1',
      botOpenId: 'ou_bot_sentinel',
      messageId: 'om_peer_question',
      rootId: 'om_root_sentinel',
      threadId: 'omt_sentinel_1',
      chatId: 'oc_thread_sentinel',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@_user_2 这有道理吗，多个标签一起效果可能还更好',
      rawContent: '{"text":"@_user_2 这有道理吗，多个标签一起效果可能还更好"}',
      mentions: [{ key: '@_user_2', openId: 'ou_peer_alex', name: 'Alex' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await t2Ready
    runtime.finishCurrentTurn('<no_reply/>')
    await t2Promise

    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(
      store.listEvents(10).some((e) => e.kind === 'silent_skip' && e.summary.includes('判断无需回复，已静默')),
    ).toBe(true)
    expect(
      store.listEvents(10).some((e) => e.summary.includes('已拦截非静默轮次的 <no_reply/>')),
    ).toBe(false)

    // Turn 3: coalesced batch containing an explicit @mention followed by an active-thread follow-up
    // Because an explicit @mention is in the batch, emitting `<no_reply/>` MUST still be intercepted with fallback.
    const t3Ready = waitNextTurn()
    const t3Busy = manager.inbound.handleInbound('bot-thread-sentinel', fakeTransport, {
      botId: 'bot-thread-sentinel',
      larkAppId: 'cli_thread_sentinel_1',
      botOpenId: 'ou_bot_sentinel',
      messageId: 'om_busy_holder',
      rootId: 'om_root_sentinel',
      threadId: 'omt_sentinel_1',
      chatId: 'oc_thread_sentinel',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '先帮我记录下第一条',
      rawContent: '{"text":"先帮我记录下第一条"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await t3Ready

    // Queue an explicit @mention and a trailing unmentioned active-thread follow-up while Turn 3 is running.
    const t4Mention = manager.inbound.handleInbound('bot-thread-sentinel', fakeTransport, {
      botId: 'bot-thread-sentinel',
      larkAppId: 'cli_thread_sentinel_1',
      botOpenId: 'ou_bot_sentinel',
      messageId: 'om_coalesced_mention',
      rootId: 'om_root_sentinel',
      threadId: 'omt_sentinel_1',
      chatId: 'oc_thread_sentinel',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@ThreadBot 这个问题怎么看',
      rawContent: '{"text":"@ThreadBot 这个问题怎么看"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_sentinel', name: 'ThreadBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    const t4Followup = manager.inbound.handleInbound('bot-thread-sentinel', fakeTransport, {
      botId: 'bot-thread-sentinel',
      larkAppId: 'cli_thread_sentinel_1',
      botOpenId: 'ou_bot_sentinel',
      messageId: 'om_coalesced_active_thread',
      rootId: 'om_root_sentinel',
      threadId: 'omt_sentinel_1',
      chatId: 'oc_thread_sentinel',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '顺便补充一条上下文',
      rawContent: '{"text":"顺便补充一条上下文"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 30))

    const t4Ready = waitNextTurn()
    runtime.finishCurrentTurn('第一条已记录')
    await t3Busy
    await t4Ready

    runtime.finishCurrentTurn('<no_reply/>')
    await Promise.all([t4Mention, t4Followup])

    expect(sendReply).toHaveBeenCalledTimes(3)
    const lastSentArg = sendReply.mock.calls[2]?.[0] as { text?: string; card?: { body?: { elements?: Array<{ content?: string }> } } }
    const lastDeliveredText =
      lastSentArg?.text ?? JSON.stringify(lastSentArg?.card ?? '')
    expect(lastDeliveredText).toContain('抱歉，当前消息不在我的职责范围内或暂无法直接回复。')
    expect(
      store.listEvents(20).some((e) => e.summary.includes('已拦截非静默轮次的 <no_reply/>')),
    ).toBe(true)

    await manager.stop()
    store.close()
  })

  it('degrades SessionTitleGuard gracefully when DSH host changes sessionTitle internals', () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const warn = vi.fn()
    const rename = vi.fn()
    let capturedListener: ((session: Session, event: SessionEvent) => void) | undefined

    const driftedCtx = {
      logger: { info: vi.fn(), warn, error: vi.fn() },
      get: (key: string) => {
        if (key === 'sessionTitle') {
          // Simulate host removing `registration.provider` while keeping public `rename`.
          return { rename }
        }
        return undefined
      },
      on: (_name: string, fn: (session: Session, event: SessionEvent) => void) => {
        capturedListener = fn
        return () => {}
      },
    } as unknown as Context

    const guard = new SessionTitleGuard(
      driftedCtx,
      store,
      new WorkspaceGrouping(driftedCtx, store),
      async () => false,
    )
    const dispose = guard.install()
    expect(warn).toHaveBeenCalledTimes(1)

    // Reactive fallback still repairs polluted titles cleanly.
    const fakeSession = {
      id: 'sess-drift-1',
      snapshotEvents: () => [
        {
          type: 'user/message',
          data: {
            content: [
              {
                type: 'text',
                text: '<system_reminder>meta</system_reminder>\n<user_message>帮我排查 SQLite 迁移日志</user_message>',
              },
            ],
          },
        },
      ],
    } as unknown as Session

    capturedListener?.(fakeSession, {
      type: 'session/title',
      data: { title: '<system_reminder>polluted' },
    } as unknown as SessionEvent)
    expect(rename).toHaveBeenCalledWith(fakeSession, '帮我排查 SQLite 迁移日志')

    dispose()
    store.close()
  })

  it('ignores unmentioned A @ B peer messages when group passive listener is not enabled even with proactive reminders enabled', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const runtime = createMockRuntimeCtx()
    const manager = new LarkBridgeManager(
      runtime.ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
      },
      store,
    )

    store.upsertBot({
      id: 'bot-no-obs',
      name: 'UnifiedBot',
      larkAppId: 'cli_no_obs',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      receivedReactionEmoji: 'OnIt',
      experimental: {
        dreaming: { enabled: false },
        proactive: {
          remindersEnabled: true,
          reminderCreationMode: 'silent',
        },
      },
    })
    store.upsertGroup({
      botId: 'bot-no-obs',
      chatId: 'oc_no_listener_chat',
      chatName: '协作群',
      enabled: true,
    })

    const addReaction = vi.fn().mockResolvedValue('rx_should_not_exist')
    const sendReply = vi.fn().mockResolvedValue({ messageId: 'om_should_not_send' })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_obs', connected: true },
      addReaction,
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    const msg: InboundLarkMessage = {
      botId: 'bot-no-obs',
      larkAppId: 'cli_no_obs',
      botOpenId: 'ou_bot_obs',
      messageId: 'om_del_in_1',
      chatId: 'oc_no_listener_chat',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_alex',
      senderType: 'user',
      text: '@_user_1 帮我评审一下这个 PR',
      rawContent: '{"text":"@_user_1 帮我评审一下这个 PR"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bob', name: 'Bob' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    await manager.inbound.handleInbound('bot-no-obs', fakeTransport, msg)

    expect(addReaction).not.toHaveBeenCalled()
    expect(sendReply).not.toHaveBeenCalled()
    expect(store.listBindings()).toHaveLength(0)

    await manager.stop()
    store.close()
  })
})
