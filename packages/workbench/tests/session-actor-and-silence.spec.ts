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
  let emitInCurrentTurn: ((event: SessionEvent) => void) | undefined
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
            emitInCurrentTurn = (event: SessionEvent) => {
              const data = (event.data ?? {}) as Record<string, unknown>
              emit(session, {
                ...event,
                data: { turn, ...data },
              } as unknown as SessionEvent)
            }
            releaseTurn = (replyText: string) => {
              emitInCurrentTurn = undefined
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
    emitCurrentTurnEvent: (event: SessionEvent) => {
      if (!emitInCurrentTurn) throw new Error('no active turn to emit event into')
      emitInCurrentTurn(event)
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

  it('scopes `POST /agent/silence` strictly to the executing batch so queued active-thread follow-ups are never silenced', async () => {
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
      id: 'bot-queue-silence',
      name: 'QueueBot',
      larkAppId: 'cli_queue_silence',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-queue-silence',
      chatId: 'oc_queue_silence',
      chatName: '研发话题群',
      enabled: true,
    })

    const sentTexts: string[] = []
    const sendReply = vi.fn().mockImplementation(async (opts: { text?: string }) => {
      if (opts.text) sentTexts.push(opts.text)
      return {
        messageId: `om_reply_${sentTexts.length}`,
        rootId: 'om_qs_root',
        threadId: 'omt_qs_1',
      }
    })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_qs', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    let sessionId = ''
    let nextTurnResolve: (() => void) | undefined
    const waitNextTurn = () =>
      new Promise<void>((resolve) => {
        nextTurnResolve = resolve
      })
    runtime.setOnTurnStarted((sid) => {
      sessionId = sid
      nextTurnResolve?.()
      nextTurnResolve = undefined
    })

    // Seed an active thread with an initial @mention turn.
    const seedReady = waitNextTurn()
    const seedP = manager.inbound.handleInbound('bot-queue-silence', fakeTransport, {
      botId: 'bot-queue-silence',
      larkAppId: 'cli_queue_silence',
      botOpenId: 'ou_bot_qs',
      messageId: 'om_qs_root',
      chatId: 'oc_queue_silence',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@QueueBot 帮我看下方案',
      rawContent: '{"text":"@QueueBot 帮我看下方案"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_qs', name: 'QueueBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await seedReady
    runtime.finishCurrentTurn('方案已确认')
    await seedP
    expect(sentTexts).toEqual(['方案已确认'])

    // Turn A (active-thread chatter) starts executing.
    const turnAReady = waitNextTurn()
    const turnAP = manager.inbound.handleInbound('bot-queue-silence', fakeTransport, {
      botId: 'bot-queue-silence',
      larkAppId: 'cli_queue_silence',
      botOpenId: 'ou_bot_qs',
      messageId: 'om_qs_turn_a',
      rootId: 'om_qs_root',
      threadId: 'omt_qs_1',
      chatId: 'oc_queue_silence',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@_peer_1 帮我查下包注册方式',
      rawContent: '{"text":"@_peer_1 帮我查下包注册方式"}',
      mentions: [{ key: '@_peer_1', openId: 'ou_peer_1', name: 'Peer' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turnAReady

    // Turn B (active-thread follow-up) arrives and queues behind Turn A on the same sessionId.
    const turnBReady = waitNextTurn()
    const turnBP = manager.inbound.handleInbound('bot-queue-silence', fakeTransport, {
      botId: 'bot-queue-silence',
      larkAppId: 'cli_queue_silence',
      botOpenId: 'ou_bot_qs',
      messageId: 'om_qs_turn_b',
      rootId: 'om_qs_root',
      threadId: 'omt_qs_1',
      chatId: 'oc_queue_silence',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '改吧',
      rawContent: '{"text":"改吧"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    // Wait until Turn B has registered its activeTurn with the shared sessionId and is queued.
    await new Promise((r) => setTimeout(r, 30))
    expect(manager.inbound.listActiveTurnSummaries().filter((t) => t.sessionId === sessionId)).toHaveLength(2)

    // Turn A calls `workmate silence`: MUST silence ONLY Turn A, never tainting queued Turn B.
    const silenceRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '问的是另一位同事，无需回复' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(silenceRes.status).toBe(200)
    expect((silenceRes.payload as { silenced: boolean }).silenced).toBe(true)

    // Turn A completes silently -> Turn B takes the slot and MUST deliver its reply!
    runtime.finishCurrentTurn('本轮已静默')
    await turnAP
    await turnBReady

    runtime.finishCurrentTurn('修改已完成并验证通过')
    await turnBP

    expect(sentTexts).toEqual(['方案已确认', '修改已完成并验证通过'])

    await manager.stop()
    store.close()
  })

  it('does not let a queued @mention turn reject `POST /agent/silence` called by the currently executing active-thread turn', async () => {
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
      id: 'bot-queue-mention',
      name: 'QueueMentionBot',
      larkAppId: 'cli_queue_mention',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-queue-mention',
      chatId: 'oc_queue_mention',
      chatName: '研发话题群',
      enabled: true,
    })

    const sentTexts: string[] = []
    const sendReply = vi.fn().mockImplementation(async (opts: { text?: string }) => {
      if (opts.text) sentTexts.push(opts.text)
      return {
        messageId: `om_qm_reply_${sentTexts.length}`,
        rootId: 'om_qm_root',
        threadId: 'omt_qm_1',
      }
    })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_qm', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    let sessionId = ''
    let nextTurnResolve: (() => void) | undefined
    const waitNextTurn = () =>
      new Promise<void>((resolve) => {
        nextTurnResolve = resolve
      })
    runtime.setOnTurnStarted((sid) => {
      sessionId = sid
      nextTurnResolve?.()
      nextTurnResolve = undefined
    })

    const seedReady = waitNextTurn()
    const seedP = manager.inbound.handleInbound('bot-queue-mention', fakeTransport, {
      botId: 'bot-queue-mention',
      larkAppId: 'cli_queue_mention',
      botOpenId: 'ou_bot_qm',
      messageId: 'om_qm_root',
      chatId: 'oc_queue_mention',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@QueueMentionBot 初始化话题',
      rawContent: '{"text":"@QueueMentionBot 初始化话题"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_qm', name: 'QueueMentionBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await seedReady
    runtime.finishCurrentTurn('已初始化')
    await seedP

    // Turn X (active-thread, silenceable) starts running.
    const turnXReady = waitNextTurn()
    const turnXP = manager.inbound.handleInbound('bot-queue-mention', fakeTransport, {
      botId: 'bot-queue-mention',
      larkAppId: 'cli_queue_mention',
      botOpenId: 'ou_bot_qm',
      messageId: 'om_qm_turn_x',
      rootId: 'om_qm_root',
      threadId: 'omt_qm_1',
      chatId: 'oc_queue_mention',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_2',
      senderType: 'user',
      text: '好的我先看一下',
      rawContent: '{"text":"好的我先看一下"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turnXReady

    // Turn Y (explicit @mention, non-silenceable) queues behind Turn X.
    const turnYReady = waitNextTurn()
    const turnYP = manager.inbound.handleInbound('bot-queue-mention', fakeTransport, {
      botId: 'bot-queue-mention',
      larkAppId: 'cli_queue_mention',
      botOpenId: 'ou_bot_qm',
      messageId: 'om_qm_turn_y',
      rootId: 'om_qm_root',
      threadId: 'omt_qm_1',
      chatId: 'oc_queue_mention',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@QueueMentionBot 请输出最终结论',
      rawContent: '{"text":"@QueueMentionBot 请输出最终结论"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_qm', name: 'QueueMentionBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(manager.inbound.listActiveTurnSummaries().filter((t) => t.sessionId === sessionId)).toHaveLength(2)

    // Turn X calls `workmate silence`: MUST succeed even though Turn Y (@mention) is queued.
    const turnXSilenceRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '纯确认语，静默跳过' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(turnXSilenceRes.status).toBe(200)
    expect((turnXSilenceRes.payload as { silenced: boolean }).silenced).toBe(true)

    runtime.finishCurrentTurn('静默说明')
    await turnXP
    await turnYReady

    // Now Turn Y (@mention) is actually executing: calling silence MUST be rejected.
    const turnYSilenceRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '尝试静默显式 @ 轮次' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(turnYSilenceRes.status).toBe(200)
    expect((turnYSilenceRes.payload as { silenced: boolean }).silenced).toBe(false)

    runtime.finishCurrentTurn('最终结论已输出')
    await turnYP

    expect(sentTexts).toEqual(['已初始化', '最终结论已输出'])

    await manager.stop()
    store.close()
  })

  it('scopes stagePendingHandoff and isSessionInFinalCollabRound to the executing turn instead of queued follow-ups', async () => {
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
      id: 'bot-queue-handoff',
      name: 'HandoffBot',
      larkAppId: 'cli_queue_handoff',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-queue-handoff',
      chatId: 'oc_queue_handoff',
      chatName: '协作话题群',
      enabled: true,
    })

    const sendReply = vi.fn().mockResolvedValue({
      messageId: 'om_qh_reply',
      rootId: 'om_qh_root',
      threadId: 'omt_qh_1',
    })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_qh', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    let sessionId = ''
    let nextTurnResolve: (() => void) | undefined
    const waitNextTurn = () =>
      new Promise<void>((resolve) => {
        nextTurnResolve = resolve
      })
    runtime.setOnTurnStarted((sid) => {
      sessionId = sid
      nextTurnResolve?.()
      nextTurnResolve = undefined
    })

    const turnAReady = waitNextTurn()
    const turnAP = manager.inbound.handleInbound('bot-queue-handoff', fakeTransport, {
      botId: 'bot-queue-handoff',
      larkAppId: 'cli_queue_handoff',
      botOpenId: 'ou_bot_qh',
      messageId: 'om_qh_root',
      chatId: 'oc_queue_handoff',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@HandoffBot 第一轮任务',
      rawContent: '{"text":"@HandoffBot 第一轮任务"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_qh', name: 'HandoffBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turnAReady

    const turnBReady = waitNextTurn()
    const turnBP = manager.inbound.handleInbound('bot-queue-handoff', fakeTransport, {
      botId: 'bot-queue-handoff',
      larkAppId: 'cli_queue_handoff',
      botOpenId: 'ou_bot_qh',
      messageId: 'om_qh_queued_b',
      rootId: 'om_qh_root',
      threadId: 'omt_qh_1',
      chatId: 'oc_queue_handoff',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@HandoffBot 第二轮排队任务',
      rawContent: '{"text":"@HandoffBot 第二轮排队任务"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_qh', name: 'HandoffBot' }],
      imageKeys: [],
      createTimeMs: Date.now() + 100,
    })
    await new Promise((r) => setTimeout(r, 30))

    // Mark queued Turn B as final collab round to verify Turn A is NOT blocked or hijacked.
    const activeMap = (
      manager.inbound as unknown as {
        activeTurns: Map<string, { id: string; messageId: string; peerCollabFinalRound?: boolean; pendingHandoff?: unknown }>
      }
    ).activeTurns
    const turnARecord = [...activeMap.values()].find((t) => t.messageId === 'om_qh_root')!
    const turnBRecord = [...activeMap.values()].find((t) => t.messageId === 'om_qh_queued_b')!
    expect(turnARecord).toBeDefined()
    expect(turnBRecord).toBeDefined()
    turnBRecord.peerCollabFinalRound = true

    expect(manager.inbound.isSessionInFinalCollabRound(sessionId)).toBe(false)
    const staged = manager.inbound.stagePendingHandoff(sessionId, {
      targetOpenId: 'ou_peer_target',
      targetName: 'PeerTarget',
      mode: 'feishu',
      summary: '请接力核查',
      artifacts: [],
      files: [],
      stagedAtMs: Date.now(),
    })
    expect(staged.matched).toBe(true)
    expect(staged.finalRoundBlocked).toBe(false)
    expect(staged.turnId).toBe(turnARecord.id)
    expect(turnARecord.pendingHandoff).toBeDefined()
    expect(turnBRecord.pendingHandoff).toBeUndefined()

    runtime.finishCurrentTurn('第一轮回复')
    await turnAP
    await turnBReady

    // Once Turn B is executing, isSessionInFinalCollabRound reflects Turn B accurately.
    expect(manager.inbound.isSessionInFinalCollabRound(sessionId)).toBe(true)
    runtime.finishCurrentTurn('第二轮回复')
    await turnBP

    await manager.stop()
    store.close()
  })

  it('does not swallow a healthy message enqueued in the microtask gap right after a queued leader is recalled', async () => {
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
      id: 'bot-recall-gap',
      name: 'RecallGapBot',
      larkAppId: 'cli_recall_gap',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      receivedReactionEmoji: 'NONE',
      router: {
        enabled: true,
        coalesceQueuedMessages: true,
        bypass: { senderTypes: ['user', 'bot'] },
      },
    })
    store.upsertGroup({
      botId: 'bot-recall-gap',
      chatId: 'oc_recall_gap',
      chatName: '测试群',
      enabled: true,
    })

    const sentTexts: string[] = []
    const sendReply = vi.fn().mockImplementation(async (opts: { text?: string }) => {
      if (opts.text) sentTexts.push(opts.text)
      return {
        messageId: `om_rg_reply_${sentTexts.length}`,
        rootId: 'om_rg_root',
        threadId: 'omt_rg_1',
      }
    })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_rg', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    let nextTurnResolve: (() => void) | undefined
    const waitNextTurn = () =>
      new Promise<void>((resolve) => {
        nextTurnResolve = resolve
      })
    runtime.setOnTurnStarted(() => {
      nextTurnResolve?.()
      nextTurnResolve = undefined
    })

    // Turn A occupies the session slot.
    const turnAReady = waitNextTurn()
    const turnAP = manager.inbound.handleInbound('bot-recall-gap', fakeTransport, {
      botId: 'bot-recall-gap',
      larkAppId: 'cli_recall_gap',
      botOpenId: 'ou_bot_rg',
      messageId: 'om_rg_root',
      chatId: 'oc_recall_gap',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@RecallGapBot 第一条',
      rawContent: '{"text":"@RecallGapBot 第一条"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_rg', name: 'RecallGapBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turnAReady

    // Turn B queues as the coalescing batch leader behind Turn A.
    const turnBP = manager.inbound.handleInbound('bot-recall-gap', fakeTransport, {
      botId: 'bot-recall-gap',
      larkAppId: 'cli_recall_gap',
      botOpenId: 'ou_bot_rg',
      messageId: 'om_rg_turn_b',
      rootId: 'om_rg_root',
      threadId: 'omt_rg_1',
      chatId: 'oc_recall_gap',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@RecallGapBot 即将撤回的消息',
      rawContent: '{"text":"@RecallGapBot 即将撤回的消息"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_rg', name: 'RecallGapBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 30))

    // Recall Turn B and IMMEDIATELY enqueue healthy Turn C in the same tick (before microtasks settle).
    const turnCReady = waitNextTurn()
    manager.inbound.handleMessageRecalled('bot-recall-gap', fakeTransport, {
      messageId: 'om_rg_turn_b',
      chatId: 'oc_recall_gap',
    })
    const turnCP = manager.inbound.handleInbound('bot-recall-gap', fakeTransport, {
      botId: 'bot-recall-gap',
      larkAppId: 'cli_recall_gap',
      botOpenId: 'ou_bot_rg',
      messageId: 'om_rg_turn_c',
      rootId: 'om_rg_root',
      threadId: 'omt_rg_1',
      chatId: 'oc_recall_gap',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@RecallGapBot 健康的新追问不能丢',
      rawContent: '{"text":"@RecallGapBot 健康的新追问不能丢"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_rg', name: 'RecallGapBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })

    await turnBP
    runtime.finishCurrentTurn('第一条回复')
    await turnAP
    await turnCReady

    runtime.finishCurrentTurn('健康的新追问已回复')
    await turnCP

    expect(sentTexts).toEqual(['第一条回复', '健康的新追问已回复'])

    await manager.stop()
    store.close()
  })

  it('blocks accidental silence after an unsent substantive reply on active-thread wakeup, delivers the buffered reply on trailing <no_reply/>, and honors explicit --force', async () => {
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
      id: 'bot-unsent-guard',
      name: 'GuardBot',
      larkAppId: 'cli_unsent_guard',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: dir,
      agentPreset: 'standard',
      useInteractiveCard: false,
      sendIntermediateMessages: false,
      receivedReactionEmoji: 'NONE',
    })
    store.upsertGroup({
      botId: 'bot-unsent-guard',
      chatId: 'oc_unsent_guard',
      chatName: '测试协作群',
      enabled: true,
    })

    const sentTexts: string[] = []
    const sendReply = vi.fn().mockImplementation(async (params: { text?: string }) => {
      sentTexts.push(params.text ?? '')
      return {
        messageId: `om_ug_reply_${sentTexts.length}`,
        rootId: 'om_ug_root',
        threadId: 'omt_ug_1',
      }
    })
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_ug', connected: true },
      addReaction: vi.fn().mockResolvedValue(undefined),
      removeReaction: vi.fn().mockResolvedValue(undefined),
      sendReply,
    } as unknown as LarkBotTransport

    let sessionId = ''
    let nextTurnResolve: (() => void) | undefined
    const waitNextTurn = () =>
      new Promise<void>((resolve) => {
        nextTurnResolve = resolve
      })
    runtime.setOnTurnStarted((sid) => {
      sessionId = sid
      nextTurnResolve?.()
      nextTurnResolve = undefined
    })

    // Seed active thread with an initial @mention turn
    const seedReady = waitNextTurn()
    const seedP = manager.inbound.handleInbound('bot-unsent-guard', fakeTransport, {
      botId: 'bot-unsent-guard',
      larkAppId: 'cli_unsent_guard',
      botOpenId: 'ou_bot_ug',
      messageId: 'om_ug_root',
      chatId: 'oc_unsent_guard',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '@GuardBot 准备发布',
      rawContent: '{"text":"@GuardBot 准备发布"}',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_ug', name: 'GuardBot' }],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await seedReady
    runtime.finishCurrentTurn('准备就绪')
    await seedP

    // 1. Active-thread turn emits substantive report, then background wakeup calls silence without --force + outputs <no_reply/>
    const turn1Ready = waitNextTurn()
    const turn1P = manager.inbound.handleInbound('bot-unsent-guard', fakeTransport, {
      botId: 'bot-unsent-guard',
      larkAppId: 'cli_unsent_guard',
      botOpenId: 'ou_bot_ug',
      messageId: 'om_ug_followup_1',
      rootId: 'om_ug_root',
      threadId: 'omt_ug_1',
      chatId: 'oc_unsent_guard',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '好了',
      rawContent: '{"text":"好了"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turn1Ready

    runtime.emitCurrentTurnEvent({
      type: 'tool/call',
      data: { step: 1, callId: 'bg_done', name: 'bash', arguments: '{"command":"check-ci"}' },
    } as unknown as SessionEvent)
    runtime.emitCurrentTurnEvent({
      type: 'tool/result',
      data: {
        step: 1,
        message: { role: 'tool', toolCallId: 'bg_done', content: [{ type: 'text', text: 'all_passed' }] },
      },
    } as unknown as SessionEvent)
    runtime.emitCurrentTurnEvent({
      type: 'assistant/message',
      data: {
        step: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '推送和提 PR 已搞定：4 项检查全部通过。' }],
        },
      },
    } as unknown as SessionEvent)

    const blockedRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '后台任务通知与刚才汇报一致，无需重复发送' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(blockedRes.status).toBe(200)
    expect(blockedRes.payload).toMatchObject({
      ok: true,
      silenced: false,
      code: 'pending_reply_not_delivered',
      source: 'interactive',
      pendingReplyChars: '推送和提 PR 已搞定：4 项检查全部通过。'.length,
    })

    // Even if the model still emits `<no_reply/>` afterward, the unsent substantive report is delivered!
    runtime.finishCurrentTurn('<no_reply/>')
    await turn1P
    expect(sentTexts).toEqual(['准备就绪', '推送和提 PR 已搞定：4 项检查全部通过。'])

    // 2. Explicit `force: true` overrides the guard and cleanly silences the turn
    const turn2Ready = waitNextTurn()
    const turn2P = manager.inbound.handleInbound('bot-unsent-guard', fakeTransport, {
      botId: 'bot-unsent-guard',
      larkAppId: 'cli_unsent_guard',
      botOpenId: 'ou_bot_ug',
      messageId: 'om_ug_followup_2',
      rootId: 'om_ug_root',
      threadId: 'omt_ug_1',
      chatId: 'oc_unsent_guard',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '再帮我看一下',
      rawContent: '{"text":"再帮我看一下"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turn2Ready

    runtime.emitCurrentTurnEvent({
      type: 'assistant/message',
      data: {
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '草稿结论，后经复核无需发送。' }] },
      },
    } as unknown as SessionEvent)

    const forcedRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '显式确认整轮静默丢弃', force: true },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(forcedRes.status).toBe(200)
    expect((forcedRes.payload as { silenced: boolean }).silenced).toBe(true)

    runtime.finishCurrentTurn('<no_reply/>')
    await turn2P
    expect(sentTexts).toEqual(['准备就绪', '推送和提 PR 已搞定：4 项检查全部通过。'])

    // 3. Provisional wait text emitted right after a built-in `schedule` timer is NOT blocked by the guard
    const turn3Ready = waitNextTurn()
    const turn3P = manager.inbound.handleInbound('bot-unsent-guard', fakeTransport, {
      botId: 'bot-unsent-guard',
      larkAppId: 'cli_unsent_guard',
      botOpenId: 'ou_bot_ug',
      messageId: 'om_ug_followup_3',
      rootId: 'om_ug_root',
      threadId: 'omt_ug_1',
      chatId: 'oc_unsent_guard',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: '先盯着，没问题就不用回我',
      rawContent: '{"text":"先盯着，没问题就不用回我"}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    })
    await turn3Ready

    runtime.emitCurrentTurnEvent({
      type: 'tool/call',
      data: {
        step: 1,
        callId: 'sched_wait',
        name: 'schedule',
        arguments: JSON.stringify({ DurationSeconds: 60, Prompt: 'Check pipeline' }),
      },
    } as unknown as SessionEvent)
    runtime.emitCurrentTurnEvent({
      type: 'tool/result',
      data: {
        step: 1,
        message: { role: 'tool', toolCallId: 'sched_wait', content: [{ type: 'text', text: 'scheduled' }] },
      },
    } as unknown as SessionEvent)
    runtime.emitCurrentTurnEvent({
      type: 'assistant/message',
      data: {
        step: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: '已设置 1 分钟后复查，请稍候。' }] },
      },
    } as unknown as SessionEvent)

    const waitSilenceRes = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'POST',
      path: '/api/workmate/agent/silence',
      body: { sessionId, reason: '复查无异常，静默结束' },
      isCliAuthenticated: true,
      principalKind: 'cli',
    })
    expect(waitSilenceRes.status).toBe(200)
    expect((waitSilenceRes.payload as { silenced: boolean }).silenced).toBe(true)

    runtime.finishCurrentTurn('<no_reply/>')
    await turn3P
    expect(sentTexts).toEqual(['准备就绪', '推送和提 PR 已搞定：4 项检查全部通过。'])

    await manager.stop()
    store.close()
  })
})

it.each([
  ['busy', 'answered'], ['idle', 'answered'],
  ['busy', 'skipped'], ['idle', 'skipped'],
] as const)('resumes the original %s actor once after a late question is %s', async (state, status) => {
  const dir = makeTempDir()
  const store = new LarkBridgeStore(dir)
  const runtime = createMockRuntimeCtx()
  const manager = new LarkBridgeManager(runtime.ctx, {
    dataDir: dir, publicBaseUrl: 'http://127.0.0.1:3880', idleSweepIntervalMs: 0,
    maxAuditEvents: 200, autoInstallCliAndSkill: false,
  }, store)
  const bot = store.upsertBot({
    id: 'actor', name: 'Actor', larkAppId: 'cli_actor', larkAppSecret: 'mock-secret',
    defaultWorkingDir: dir, workspaceName: 'Demo', agentPreset: 'standard', groupAccessMode: 'all_joined',
    idleCloseMinutes: 1, receivedReactionEmoji: 'NONE', adminUsers: ['ou_owner'], adminCliControlEnabled: true,
  })
  const sendReply = vi.fn(async () => ({ messageId: 'om_sent', rootId: 'om_root' }))
  const transport = {
    state: { botOpenId: 'ou_actor', connected: true }, sendReply,
    addReaction: vi.fn(), removeReaction: vi.fn(),
  } as unknown as LarkBotTransport
  vi.spyOn(manager.connections, 'getTransport').mockReturnValue(transport)
  vi.spyOn(manager.facade, 'sendOriginCard').mockResolvedValue({ messageId: 'om_card' })
  vi.spyOn(manager.facade, 'patchOriginCard').mockResolvedValue(undefined)
  const sessions: string[] = []
  const prompts: string[] = []
  runtime.setOnTurnStarted((sid) => sessions.push(sid))
  const turn = manager.inbound.handleInbound(bot.id, transport, {
    botId: bot.id, larkAppId: bot.larkAppId, botOpenId: 'ou_actor',
    messageId: 'om_in', rootId: 'om_root', threadId: 'omt_thread', chatId: 'oc_chat',
    chatType: 'group', msgType: 'text', senderType: 'user', senderOpenId: 'ou_owner',
    text: '@Actor choose', rawContent: '', imageKeys: [], createTimeMs: Date.now(),
    mentions: [{ name: 'Actor', openId: 'ou_actor', key: '@_bot' }],
  })
  try {
    await vi.waitFor(() => expect(sessions).toHaveLength(1), { timeout: 4000 })
    const sessionId = sessions[0]!
    const agent = manager.sessions.getActor(sessionId)!.handle!.agent
    const followup = agent.followup.bind(agent)
    vi.spyOn(agent, 'followup').mockImplementation((msg) => {
      prompts.push(JSON.stringify(msg.content))
      return followup(msg)
    })
    vi.useFakeTimers()
    const req = manager.questions.requestForSession({
      sessionId, timeoutMs: 5000,
      questions: [{ id: 'q', question: '请选颜色', options: [{ label: '蓝' }, { label: '绿' }] }],
    })
    await vi.advanceTimersByTimeAsync(5000)
    const result = await req
    vi.useRealTimers()
    expect(result.status).toBe('pending')
    const finish = async () => {
      runtime.finishCurrentTurn('待确认')
      await turn
    }
    if (state === 'idle') {
      await finish()
      expect(await manager.sweepIdleBindings(Date.now() + 3600_000)).toBe(0)
    }
    const submission = status === 'skipped'
      ? { skip: true }
      : { answers: [{ id: 'q', selected: ['绿'], custom: '松果' }] }
    const answer = () => manager.questions.answerFromOwnerWeb(result.questionId!, submission)
    expect(answer().ok).toBe(true)
    expect(answer().ok).toBe(false)
    if (state === 'busy') {
      await new Promise((r) => setTimeout(r, 50))
      expect(sessions).toHaveLength(1)
      await finish()
    }
    await vi.waitFor(() => expect(sessions).toHaveLength(2), { timeout: 4000 })
    expect(sessions[1]).toBe(sessionId)
    expect(prompts).toHaveLength(1)
    for (const text of ['请选颜色', '蓝', '绿', status]) expect(prompts[0]).toContain(text)
    if (status === 'answered') expect(prompts[0]).toContain('松果')
    expect(manager.inbound.getExecutingTurnContext(sessionId)).toMatchObject({
      senderType: 'bot', batchAllHuman: false, replyToMessageId: 'om_root',
    })
    const admin = await dispatchLarkApiRequest(runtime.ctx, manager, {
      method: 'GET', path: '/api/workmate/auth/status', sessionId,
      isCliAuthenticated: true, principalKind: 'cli',
    })
    expect(admin).toMatchObject({ status: 403, payload: { code: 'admin_cli_not_admin' } })
    runtime.finishCurrentTurn(status === 'answered' ? '绿 松果' : '已跳过')
    await vi.waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2))
    expect(sendReply).toHaveBeenLastCalledWith(expect.objectContaining({
      chatId: 'oc_chat', replyToMessageId: 'om_root', replyMode: 'new-topic',
    }))
    expect(manager.questions.listPending()).toHaveLength(0)
    expect(manager.questions.listRecent()[0]?.status).toBe(status)
    expect(store.listEvents().filter((event) => event.kind === 'inbound')).toMatchObject([
      { sessionId, summary: 'active-thread → standard · Demo（提问续办）' },
      { sessionId, summary: 'mention → standard · Demo' },
    ])
  } finally {
    vi.useRealTimers()
    await manager.stop()
    store.close()
  }
}, 12000)
