import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  TurnAbortedError,
  TurnFinalReplyTracker,
  detectRuntimeExecutorErrorBanner,
  reattachTurnAndCollectReply,
  runTurnAndCollectReply,
} from '../src/turn-runner.js'

describe('TurnFinalReplyTracker & runTurnAndCollectReply', () => {
  it('ignores intermediate progress commentary before/with tool calls and returns only the final response', () => {
    const tracker = new TurnFinalReplyTracker()

    // Step 1: commentary + tool call advertisement
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'planning...' },
            { type: 'text', text: '我会先读取仓库规范，再重新查询全部开启 MR。' },
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)

    // Step 2: more commentary + tool call
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: {
          content: [
            { type: 'text', text: '已核对到 5 个开启 MR，接下来核对旧 MR 是否已被后续变更覆盖。' },
            { type: 'tool-call', id: 'c2', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 2, callId: 'c2', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)

    // Step 3: final answer (no tool call)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 3,
        message: {
          content: [
            { type: 'reasoning', text: 'ready to report' },
            { type: 'text', text: '**巡检时间：2026-11-21**\n\n共 5 个开启 MR。' },
          ],
        },
      },
    } as unknown as SessionEvent)

    expect(tracker.result()).toBe('**巡检时间：2026-11-21**\n\n共 5 个开启 MR。')
  })

  it('picks only the last text block when commentary and final_answer appear in the same step', () => {
    const tracker = new TurnFinalReplyTracker()

    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '我先整理一下最终结论。' },
            { type: 'reasoning', text: 'double checking...' },
            { type: 'text', text: '最终结论：所有服务健康。' },
          ],
        },
      },
    } as unknown as SessionEvent)

    expect(tracker.result()).toBe('最终结论：所有服务健康。')
  })

  it('preserves empty result for silent-skip turns even if pre-tool commentary was emitted earlier', () => {
    const tracker = new TurnFinalReplyTracker()

    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '先检查群上下文。' },
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)

    // Final step decides silent skip (reasoning only / empty text)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: {
          content: [{ type: 'reasoning', text: '无需回复，返回空文本' }],
        },
      },
    } as unknown as SessionEvent)

    expect(tracker.result()).toBe('')
  })

  it.each(['submit', 'reattach'])('rejects a failed answer checkpoint after listener cleanup (%s)', async mode => {
    const events = [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'assistant/message', seq: 2, data: { turn: 1, message: {
        content: [{ type: 'text', text: '正文\n```workmate-page\n<button>示例</button>\n```' }],
      } } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ] as unknown as SessionEvent[]
    const listeners = new Set<(s: Session, event: SessionEvent) => void>()
    const ctx = { on(_: string, cb: (s: Session, event: SessionEvent) => void) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    } } as unknown as Context
    const session = { id: 'session-answer-' + mode, snapshotEvents: () => events } as unknown as Session
    const agent = { session, followup() {
      for (const event of events) for (const cb of listeners) cb(session, event)
    } } as unknown as Agent
    const failure = new Error('checkpoint failed')
    const onAnswer = vi.fn(() => { throw failure })
    const pending = mode === 'submit'
      ? runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '演示' }], { onAnswer })
      : reattachTurnAndCollectReply(ctx, agent, { targetTurn: 1, onAnswer })
    await expect(pending).rejects.toBe(failure)
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ seq: 2, redacted: true })
    expect(listeners.size).toBe(0)
  })

  it('runTurnAndCollectReply resolves with only the terminal response of the turn', async () => {
    const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
    const session = { id: 'session-turn-test' } as unknown as Session
    const ctx = {
      on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
        handlers.push(fn)
        return () => {}
      },
    } as unknown as Context

    const emit = (ev: Record<string, unknown>) => {
      for (const h of handlers) h(session, ev as unknown as SessionEvent)
    }

    const agent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 2 } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 2,
            step: 1,
            message: {
              content: [
                { type: 'text', text: '正在执行命令排查…' },
                { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' },
              ],
            },
          },
        })
        emit({ type: 'tool/call', data: { turn: 2, step: 1, callId: 'tc1', name: 'bash', arguments: '{}' } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 2,
            step: 2,
            message: {
              content: [{ type: 'text', text: '排查完毕：一切正常。' }],
            },
          },
        })
        emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent

    const reply = await runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '检查状态' }])
    expect(reply).toBe('排查完毕：一切正常。')
  })

  it('dispatches intermediate messages immediately upon step commit without concatenating into final reply', async () => {
    const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
    const session = { id: 'session-stream-progress' } as unknown as Session
    const ctx = {
      on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
        handlers.push(fn)
        return () => {}
      },
    } as unknown as Context

    const emit = (ev: Record<string, unknown>) => {
      for (const h of handlers) h(session, ev as unknown as SessionEvent)
    }

    const timeline: string[] = []
    let finishTurn!: () => void

    const agent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 5 } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 5,
            step: 1,
            message: {
              content: [
                { type: 'text', text: '第 1 步：读取仓库规范。' },
                { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' },
              ],
            },
          },
        })
        emit({ type: 'tool/call', data: { turn: 5, step: 1, callId: 'tc1', name: 'bash', arguments: '{}' } })

        finishTurn = () => {
          emit({
            type: 'assistant/message',
            data: {
              turn: 5,
              step: 2,
              message: {
                content: [
                  { type: 'text', text: '第 2 步：核对 CI 结果。' },
                  { type: 'tool-call', id: 'tc2', name: 'bash', arguments: '{}' },
                ],
              },
            },
          })
          emit({ type: 'tool/call', data: { turn: 5, step: 2, callId: 'tc2', name: 'bash', arguments: '{}' } })
          emit({
            type: 'assistant/message',
            data: {
              turn: 5,
              step: 3,
              message: {
                content: [{ type: 'text', text: '最终结论：共 2 个待审 MR。' }],
              },
            },
          })
          emit({ type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
        }
      },
    } as unknown as Agent

    const replyPromise = runTurnAndCollectReply(
      ctx,
      agent,
      [{ type: 'text', text: '巡检 MR' }],
      {
        onIntermediate: async (stepText) => {
          timeline.push(`intermediate:${stepText}`)
        },
      },
    )

    // Before turn/end is even emitted, Step 1 intermediate message MUST already be dispatched!
    await Promise.resolve()
    expect(timeline).toEqual(['intermediate:第 1 步：读取仓库规范。'])

    finishTurn()
    const finalReply = await replyPromise
    timeline.push(`final:${finalReply}`)

    expect(timeline).toEqual([
      'intermediate:第 1 步：读取仓库规范。',
      'intermediate:第 2 步：核对 CI 结果。',
      'final:最终结论：共 2 个待审 MR。',
    ])
  })

  it('rejects immediately with TurnAbortedError when Cordis fiber disposes in LIFO order before turn/end arrives', async () => {
    const disposables: Array<() => void> = []
    const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
    const session = { id: 'session-hmr-dispose' } as unknown as Session

    const ctx = {
      on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
        handlers.push(fn)
        const off = () => {
          const idx = handlers.indexOf(fn)
          if (idx >= 0) handlers.splice(idx, 1)
        }
        disposables.push(off)
        return off
      },
      effect(execute: () => () => void) {
        const cleanup = execute()
        let active = true
        const off = () => {
          if (!active) return
          active = false
          cleanup()
        }
        disposables.push(off)
        return off
      },
    } as unknown as Context

    const agent = {
      session,
      followup() {
        for (const h of handlers) h(session, { type: 'turn/start', data: { turn: 4 } } as unknown as SessionEvent)
      },
    } as unknown as Agent

    const promise = runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '继续排查' }])

    // Simulate Cordis LIFO disposal during HMR: later-registered effects dispose before manager.stop() emits turn/end.
    for (const dispose of disposables.splice(0).reverse()) {
      dispose()
    }

    await expect(promise).rejects.toSatisfy(
      (err: unknown) => err instanceof TurnAbortedError && err.kind === 'disposed',
    )
    expect(handlers).toHaveLength(0)
  })

  it('rejects with TurnAbortedError when AbortSignal triggers and when turn/end reports aborted or interrupted', async () => {
    const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
    const session = { id: 'session-abort-cases' } as unknown as Session
    const ctx = {
      on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
        handlers.push(fn)
        return () => {
          const idx = handlers.indexOf(fn)
          if (idx >= 0) handlers.splice(idx, 1)
        }
      },
    } as unknown as Context

    const emit = (ev: Record<string, unknown>) => {
      for (const h of [...handlers]) h(session, ev as unknown as SessionEvent)
    }

    // 1. Signal abort while in-flight
    const ac = new AbortController()
    const hangingAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 1 } })
      },
    } as unknown as Agent
    const signalPromise = runTurnAndCollectReply(ctx, hangingAgent, [{ type: 'text', text: 'A' }], {
      signal: ac.signal,
    })
    ac.abort()
    await expect(signalPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof TurnAbortedError && err.kind === 'disposed',
    )
    expect(handlers).toHaveLength(0)

    // 2. turn/end aborted by user
    const userStopAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 2 } })
        emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
      },
    } as unknown as Agent
    await expect(
      runTurnAndCollectReply(ctx, userStopAgent, [{ type: 'text', text: 'B' }]),
    ).rejects.toSatisfy((err: unknown) => err instanceof TurnAbortedError && err.kind === 'user')

    // 3. turn/end interrupted
    const interruptedAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 3 } })
        emit({ type: 'turn/end', data: { turn: 3, reason: { kind: 'interrupted' } } })
      },
    } as unknown as Agent
    await expect(
      runTurnAndCollectReply(ctx, interruptedAgent, [{ type: 'text', text: 'C' }]),
    ).rejects.toSatisfy((err: unknown) => err instanceof TurnAbortedError && err.kind === 'interrupted')

    // 4. turn/end aborted by hook preserves custom hook reason
    const hookAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 4 } })
        emit({
          type: 'turn/end',
          data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'hook', reason: '策略拦截' } } },
        })
      },
    } as unknown as Agent
    await expect(
      runTurnAndCollectReply(ctx, hookAgent, [{ type: 'text', text: 'D' }]),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TurnAbortedError && err.kind === 'hook' && err.message === '策略拦截',
    )
  })

  it('resolves completed turns on a real Cordis Context without self-aborting on ctx.effect cleanup, and survives dispose during intermediate flush', async () => {
    const root = new Context()
    let pluginCtx!: Context
    let ready1!: () => void
    const fiber1Ready = new Promise<void>((resolve) => {
      ready1 = resolve
    })
    const fiber = root.plugin((ctx) => {
      pluginCtx = ctx
      ready1()
    })
    await fiber1Ready

    const session = { id: 'session-real-cordis' } as unknown as Session
    const emit = (ev: Record<string, unknown>) => {
      ;(root as unknown as { emit: (name: string, ...args: unknown[]) => void }).emit(
        'session/event',
        session,
        ev as unknown as SessionEvent,
      )
    }

    // 1. Synchronous turn/end completion on real Cordis Context (verifies offDispose does not self-reject)
    const syncAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 1 } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { content: [{ type: 'text', text: '同步完成回复' }] },
          },
        })
        emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent
    const syncReply = await runTurnAndCollectReply(pluginCtx, syncAgent, [{ type: 'text', text: 'Q1' }])
    expect(syncReply).toBe('同步完成回复')
    expect(pluginCtx.fiber.getEffects()).toEqual([])

    // 2. Asynchronous turn/end completion with slow onIntermediate; dispose + AbortSignal during flush
    let releaseIntermediate!: () => void
    const intermediateGate = new Promise<void>((resolve) => {
      releaseIntermediate = resolve
    })
    const ac = new AbortController()
    let finishAsyncTurn!: () => void
    const asyncAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 2 } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 2,
            step: 1,
            message: {
              content: [
                { type: 'text', text: '阶段进度' },
                { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' },
              ],
            },
          },
        })
        emit({ type: 'tool/call', data: { turn: 2, step: 1, callId: 'tc1', name: 'bash', arguments: '{}' } })
        finishAsyncTurn = () => {
          emit({
            type: 'assistant/message',
            data: {
              turn: 2,
              step: 2,
              message: { content: [{ type: 'text', text: '异步最终回复' }] },
            },
          })
          emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
        }
      },
    } as unknown as Agent

    const deliveredIntermediate: string[] = []
    const asyncPromise = runTurnAndCollectReply(pluginCtx, asyncAgent, [{ type: 'text', text: 'Q2' }], {
      signal: ac.signal,
      onIntermediate: async (stepText) => {
        await intermediateGate
        deliveredIntermediate.push(stepText)
      },
    })
    expect(pluginCtx.fiber.getEffects().map((e) => e.label)).toContain('workmate.turn-runner')

    finishAsyncTurn()
    // Effect and event listener should already be detached on turn/end before flush finishes
    expect(pluginCtx.fiber.getEffects()).toEqual([])

    // Trigger both abort signal and real Cordis fiber disposal while intermediate flush is still pending
    ac.abort()
    await fiber.dispose()
    releaseIntermediate()

    expect(await asyncPromise).toBe('异步最终回复')
    expect(deliveredIntermediate).toEqual(['阶段进度'])

    // 3. Real Cordis fiber disposal while a turn is still running rejects with TurnAbortedError('disposed')
    let pluginCtx2!: Context
    let ready2!: () => void
    const fiber2Ready = new Promise<void>((resolve) => {
      ready2 = resolve
    })
    const fiber2 = root.plugin((ctx) => {
      pluginCtx2 = ctx
      ready2()
    })
    await fiber2Ready
    const hangingAgent = {
      session,
      followup() {
        emit({ type: 'turn/start', data: { turn: 3 } })
      },
    } as unknown as Agent
    const inFlight = runTurnAndCollectReply(pluginCtx2, hangingAgent, [{ type: 'text', text: 'Q3' }])
    await fiber2.dispose()
    await expect(inFlight).rejects.toSatisfy(
      (err: unknown) => err instanceof TurnAbortedError && err.kind === 'disposed',
    )
  })

  it('ignores zero-width/invisible text blocks in TurnFinalReplyTracker and avoids hijacking another caller turn by user/message id', async () => {
    // 1. Invisible-only text (\u200b) is never treated as final reply or intermediate message,
    //    and a trailing invisible message does not erase a real prior final text.
    const intermediates: string[] = []
    const tracker1 = new TurnFinalReplyTracker({
      onIntermediate: (t) => {
        intermediates.push(t)
      },
    })
    tracker1.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '\u200b' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] },
      },
    } as unknown as SessionEvent)
    tracker1.onEvent({ type: 'tool/call', data: { turn: 1, step: 1 } } as unknown as SessionEvent)
    tracker1.onEvent({
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '\u200b\u200c' }] } },
    } as unknown as SessionEvent)
    await tracker1.flush()
    expect(intermediates).toEqual([])
    expect(tracker1.result()).toBe('')

    const tracker2 = new TurnFinalReplyTracker()
    tracker2.onEvent({
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '真实有效回复' }] } },
    } as unknown as SessionEvent)
    tracker2.onEvent({
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '\u200b' }] } },
    } as unknown as SessionEvent)
    expect(tracker2.result()).toBe('真实有效回复')

    // 2. runTurnAndCollectReply releases a turn whose user/message.id belongs to another caller (e.g. Web UI)
    //    and keeps waiting for its own userMessage.id turn.
    const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
    const session = { id: 'session-isolation' } as unknown as Session
    const ctx = {
      on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
        handlers.push(fn)
        return () => {
          const idx = handlers.indexOf(fn)
          if (idx >= 0) handlers.splice(idx, 1)
        }
      },
    } as unknown as Context
    const emit = (ev: Record<string, unknown>) => {
      for (const h of [...handlers]) h(session, ev as unknown as SessionEvent)
    }

    const agent = {
      session,
      followup(msg: { id?: string }) {
        // First, an unrelated Web UI turn starts & finishes
        emit({ type: 'turn/start', data: { turn: 10 } })
        emit({ type: 'user/message', data: { id: 'web-ui-msg-999', source: { kind: 'user' } } })
        emit({
          type: 'assistant/message',
          data: { turn: 10, message: { content: [{ type: 'text', text: '这是 Web 端的私密回复' }] } },
        })
        emit({ type: 'turn/end', data: { turn: 10, reason: { kind: 'completed' } } })

        // Then our actual Feishu turn runs
        emit({ type: 'turn/start', data: { turn: 11 } })
        emit({ type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
        emit({
          type: 'assistant/message',
          data: { turn: 11, message: { content: [{ type: 'text', text: '这是飞书这轮的正确回复' }] } },
        })
        emit({ type: 'turn/end', data: { turn: 11, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent

    const reply = await runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '飞书提问' }])
    expect(reply).toBe('这是飞书这轮的正确回复')
  })

  it('logs a diagnostic warning when turn/end stalls for >= 3s after step/end', async () => {
    vi.useFakeTimers()
    try {
      const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
      const warn = vi.fn()
      const session = { id: 'session-stall-diag' } as unknown as Session
      const ctx = {
        logger: { warn },
        on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
          handlers.push(fn)
          return () => {
            const idx = handlers.indexOf(fn)
            if (idx >= 0) handlers.splice(idx, 1)
          }
        },
      } as unknown as Context
      const emit = (ev: Record<string, unknown>) => {
        for (const h of [...handlers]) h(session, ev as unknown as SessionEvent)
      }

      const slowAgent = {
        session,
        followup(msg: { id?: string }) {
          emit({ type: 'turn/start', data: { turn: 1 } })
          emit({ type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
          emit({
            type: 'assistant/message',
            data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '模型已回复' }] } },
          })
          emit({ type: 'step/end', data: { turn: 1, step: 1 } })
          setTimeout(() => {
            emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
          }, 18_200)
        },
      } as unknown as Agent

      const slowPromise = runTurnAndCollectReply(ctx, slowAgent, [{ type: 'text', text: 'hello' }])
      await vi.advanceTimersByTimeAsync(18_200)
      expect(await slowPromise).toBe('模型已回复')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('post-step turn-stopping stall detected: 18200ms')
      expect(warn.mock.calls[0]?.[0]).toContain('workspace-changes')

      warn.mockClear()
      const fastAgent = {
        session,
        followup(msg: { id?: string }) {
          emit({ type: 'turn/start', data: { turn: 2 } })
          emit({ type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
          emit({
            type: 'assistant/message',
            data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '秒回' }] } },
          })
          emit({ type: 'step/end', data: { turn: 2, step: 1 } })
          setTimeout(() => {
            emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
          }, 120)
        },
      } as unknown as Agent
      const fastPromise = runTurnAndCollectReply(ctx, fastAgent, [{ type: 'text', text: 'hi' }])
      await vi.advanceTimersByTimeAsync(120)
      expect(await fastPromise).toBe('秒回')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects standalone runtime executor error banners while allowing multi-line replies quoting the banner', async () => {
    expect(
      detectRuntimeExecutorErrorBanner(
        '\n⚠ agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED\n',
      ),
    ).toBe(
      'agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED',
    )
    expect(
      detectRuntimeExecutorErrorBanner(
        '排查结论：\n⚠ agent executor error: expected pending tool step at index 79\n根因已修复。',
      ),
    ).toBeUndefined()
    expect(detectRuntimeExecutorErrorBanner('正常回答文本')).toBeUndefined()

    const handlers: Array<(s: Session, ev: SessionEvent) => void> = []
    const session = { id: 'session-executor-banner' } as unknown as Session
    const ctx = {
      on(_event: string, fn: (s: Session, ev: SessionEvent) => void) {
        handlers.push(fn)
        return () => {
          const idx = handlers.indexOf(fn)
          if (idx >= 0) handlers.splice(idx, 1)
        }
      },
    } as unknown as Context
    const emit = (ev: Record<string, unknown>) => {
      for (const h of [...handlers]) h(session, ev as unknown as SessionEvent)
    }

    const failingBannerAgent = {
      session,
      followup(msg: { id?: string }) {
        emit({ type: 'turn/start', data: { turn: 1 } })
        emit({ type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: {
              content: [
                {
                  type: 'text',
                  text: '\n⚠ agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED\n',
                },
              ],
            },
          },
        })
        emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent

    await expect(
      runTurnAndCollectReply(ctx, failingBannerAgent, [{ type: 'text', text: 'check' }]),
    ).rejects.toThrow(
      'agent executor error: expected pending tool step at index 79, got status CORTEX_STEP_STATUS_CANCELED',
    )

    const quotedExplanationAgent = {
      session,
      followup(msg: { id?: string }) {
        emit({ type: 'turn/start', data: { turn: 2 } })
        emit({ type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
        emit({
          type: 'assistant/message',
          data: {
            turn: 2,
            step: 1,
            message: {
              content: [
                {
                  type: 'text',
                  text: '复盘说明：\n⚠ agent executor error: expected pending tool step at index 79\n已通过进程池隔离修复。',
                },
              ],
            },
          },
        })
        emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent

    await expect(
      runTurnAndCollectReply(ctx, quotedExplanationAgent, [{ type: 'text', text: 'explain' }]),
    ).resolves.toContain('已通过进程池隔离修复')
  })

  it('notifies onSilenceInvalidated when a built-in schedule wait timer completes inside the same turn', async () => {
    let listener: ((session: Session, event: SessionEvent) => void) | undefined
    const ctx = {
      on(_name: string, fn: (session: Session, event: SessionEvent) => void) {
        listener = fn
        return () => {
          listener = undefined
        }
      },
    } as unknown as Context
    const session = { id: 'sess-schedule-wakeup' } as Session
    const emit = (ev: unknown) => listener?.(session, ev as SessionEvent)

    const invalidated: string[] = []
    const agent = {
      session,
      followup(msg: { id?: string }) {
        emit({ type: 'turn/start', data: { turn: 1 } })
        emit({ type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
        emit({
          type: 'tool/call',
          data: {
            turn: 1,
            callId: 'call_timer_1',
            name: 'schedule',
            arguments: JSON.stringify({ DurationSeconds: 60, Prompt: 'Check build' }),
          },
        })
        emit({
          type: 'tool/result',
          data: {
            turn: 1,
            message: {
              role: 'tool',
              toolCallId: 'call_timer_1',
              isError: false,
              content: [{ type: 'text', text: 'completed' }],
            },
          },
        })
        emit({
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 2,
            message: { content: [{ type: 'text', text: '构建与评测全部完成' }] },
          },
        })
        emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent

    const reply = await runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '跑压测' }], {
      onSilenceInvalidated: (cause) => invalidated.push(cause),
    })

    expect(reply).toBe('构建与评测全部完成')
    expect(invalidated).toEqual(['schedule_wakeup'])
  })

  it('dispatches standalone non-tool replies via onStandaloneReply even when onIntermediate is omitted, while still filtering tool commentary', async () => {
    const standaloneSent: string[] = []
    const tracker = new TurnFinalReplyTracker({
      onStandaloneReply: (text) => {
        standaloneSent.push(text)
      },
    })

    // Step 1: tool-accompanied commentary -> MUST stay filtered when onIntermediate is omitted
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '先检查分支状态。' },
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
    } as unknown as SessionEvent)

    // Step 2: complete standalone non-tool report (before background wakeup)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: {
          content: [{ type: 'text', text: '完整修复报告：根因、改动与验收结果汇总。' }],
        },
      },
    } as unknown as SessionEvent)
    // Not yet dispatched because no open tools and no continuation yet
    await tracker.flush()
    expect(standaloneSent).toEqual([])

    // Step 3: background task wakes up the turn and runs a cleanup tool, followed by a short tail
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 3,
        message: {
          content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: '{}' }],
        },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 3, callId: 'c2', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 3, message: { toolCallId: 'c2', content: [{ type: 'text', text: 'deleted' }] } },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 4,
        message: {
          content: [{ type: 'text', text: '远端分支也已清理完毕。' }],
        },
      },
    } as unknown as SessionEvent)

    await tracker.flush()
    expect(standaloneSent).toEqual(['完整修复报告：根因、改动与验收结果汇总。'])
    expect(tracker.result()).toBe('远端分支也已清理完毕。')
    expect(tracker.standaloneCount).toBe(1)
  })

  it('immediately dispatches standalone stage replies while background tools remain open', async () => {
    const timeline: string[] = []
    const tracker = new TurnFinalReplyTracker({
      onStandaloneReply: (text) => {
        timeline.push(`standalone:${text}`)
      },
    })

    // Open a background schedule timer tool
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'tool-call', id: 'sched_1', name: 'schedule', arguments: '{}' }] },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'sched_1', name: 'schedule', arguments: '{}' },
    } as unknown as SessionEvent)

    // Emit stage 1 standalone report BEFORE sched_1 completes
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '### 阶段 1 汇报\n首批变更已下发。' }] },
      },
    } as unknown as SessionEvent)

    await tracker.flush()
    // Dispatched immediately without waiting for sched_1 to complete!
    expect(timeline).toEqual(['standalone:### 阶段 1 汇报\n首批变更已下发。'])

    // Timer completes and final stage finishes
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'sched_1', content: [{ type: 'text', text: 'completed' }] } },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: '### 阶段 2 汇报\n全部完成。' }] },
      },
    } as unknown as SessionEvent)

    await tracker.flush()
    expect(timeline).toEqual(['standalone:### 阶段 1 汇报\n首批变更已下发。'])
    expect(tracker.result()).toBe('### 阶段 2 汇报\n全部完成。')
  })

  it('supersedes mid-turn standalone wait text with the terminal reply (mirroring to CoT) while preserving the last standalone reply if trailing cleanup emits no new text', () => {
    const cotMirrored: string[] = []
    const tracker = new TurnFinalReplyTracker({
      onMidTurnStandalone: (text) => cotMirrored.push(text),
    })

    // Background command stays open while model emits a waiting note
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'Waiting for build and unit tests.' }] },
      },
    } as unknown as SessionEvent)
    expect(cotMirrored).toEqual(['Waiting for build and unit tests.'])
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
    } as unknown as SessionEvent)

    // Substantive standalone reply emitted, followed by trailing silent cleanup tool
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: '主报告内容。' }] },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 3, callId: 'c2', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 3, message: { toolCallId: 'c2', content: [{ type: 'text', text: 'ok' }] } },
    } as unknown as SessionEvent)

    // Trailing cleanup emitted no new text -> substantive report is preserved, wait text is NOT prepended
    expect(tracker.result()).toBe('主报告内容。')
    expect(cotMirrored).toEqual(['Waiting for build and unit tests.'])

    // If a newer standalone reply arrives later, it supersedes cleanly and mirrors the prior one to CoT
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 4,
        message: { content: [{ type: 'text', text: '最终完整结论。' }] },
      },
    } as unknown as SessionEvent)
    expect(tracker.result()).toBe('最终完整结论。')
    expect(cotMirrored).toEqual(['Waiting for build and unit tests.', '主报告内容。'])
  })

  it('does not leak earlier mid-turn standalone wait text when the turn terminates with a silent sentinel', () => {
    const cotMirrored: string[] = []
    const tracker = new TurnFinalReplyTracker({
      onMidTurnStandalone: (text) => cotMirrored.push(text),
    })

    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'Waiting for background command...' }] },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: '<no_reply/>' }] },
      },
    } as unknown as SessionEvent)

    expect(tracker.result()).toBe('<no_reply/>')
    expect(cotMirrored).toEqual(['Waiting for background command...'])
  })

  it('never leaks silent sentinels via onStandaloneReply and aligns skipFirstIntermediates with enabled handlers only', async () => {
    const sent: string[] = []
    const tracker = new TurnFinalReplyTracker({
      // onIntermediate omitted (sendIntermediateMessages: false)
      onStandaloneReply: (text) => {
        sent.push(text)
      },
      skipFirstIntermediates: 1,
    })

    // Commentary #1 (disabled -> MUST NOT consume skipFirstIntermediates budget!)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '工具前旁白' },
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    } as unknown as SessionEvent)

    // Standalone #1 (already sent before hot-reload -> skipped by skipFirstIntermediates=1)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '阶段 1（重载前已发）' }] },
      },
    } as unknown as SessionEvent)

    // Silent sentinel while tool open -> never dispatched
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '<no_reply/>' }] },
      },
    } as unknown as SessionEvent)

    // Standalone #2 (emitted during reload gap -> MUST be delivered!)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '阶段 2（重载窗口内新产生）' }] },
      },
    } as unknown as SessionEvent)

    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: '最终总结' }] },
      },
    } as unknown as SessionEvent)

    await tracker.flush()
    expect(sent).toEqual(['阶段 2（重载窗口内新产生）'])
    expect(tracker.result()).toBe('最终总结')
  })

  it('preserves an earlier unsent substantive reply when a trailing bare <no_reply/> arrives after a closed tool wakeup', () => {
    const unsentHistory: Array<string | undefined> = []
    const tracker = new TurnFinalReplyTracker({
      preserveSubstantiveOnTrailingSentinel: true,
      onUnsentSubstantiveChange: (text) => unsentHistory.push(text),
    })

    // Step 1: command completes cleanly before model summarizes
    tracker.onEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"git status"}' },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
    } as unknown as SessionEvent)

    // Step 2: model emits full substantive report with no open tools
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: 'PR #42 已创建，4 项检查全部通过。' }] },
      },
    } as unknown as SessionEvent)
    expect(tracker.unsentSubstantiveReply).toBe('PR #42 已创建，4 项检查全部通过。')
    expect(unsentHistory).toEqual(['PR #42 已创建，4 项检查全部通过。'])

    // Step 3: async completion notification wakes the same turn; agent mistakenly invokes silence and outputs <no_reply/>
    tracker.onEvent({
      type: 'tool/call',
      data: {
        turn: 1,
        step: 3,
        callId: 'c2',
        name: 'bash',
        arguments: '{"command":"workmate silence --reason \\"duplicate task notice\\""}',
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: {
        turn: 1,
        step: 3,
        message: { toolCallId: 'c2', content: [{ type: 'text', text: '{"ok":true,"silenced":false}' }] },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 4,
        message: { content: [{ type: 'text', text: '\n\n<no_reply/>' }] },
      },
    } as unknown as SessionEvent)

    expect(tracker.unsentSubstantiveReply).toBe('PR #42 已创建，4 项检查全部通过。')
    expect(tracker.result()).toBe('PR #42 已创建，4 项检查全部通过。')
  })

  it('still clears provisional wait text emitted right after a built-in schedule timer when a later step emits <no_reply/>', () => {
    const cotMirrored: string[] = []
    const unsentHistory: Array<string | undefined> = []
    const tracker = new TurnFinalReplyTracker({
      preserveSubstantiveOnTrailingSentinel: true,
      onMidTurnStandalone: (text) => cotMirrored.push(text),
      onUnsentSubstantiveChange: (text) => unsentHistory.push(text),
    })

    // Built-in schedule tool returns immediately in ACP runtimes, followed by a waiting note
    tracker.onEvent({
      type: 'tool/call',
      data: {
        turn: 1,
        step: 1,
        callId: 'sched_1',
        name: 'schedule',
        arguments: JSON.stringify({ DurationSeconds: 120, Prompt: 'Re-check CI' }),
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'sched_1', content: [{ type: 'text', text: 'Timer scheduled' }] },
      },
    } as unknown as SessionEvent)
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: '已设 2 分钟后复查，请稍候。' }] },
      },
    } as unknown as SessionEvent)

    expect(tracker.unsentSubstantiveReply).toBeUndefined()
    expect(unsentHistory).toEqual([])
    expect(cotMirrored).toEqual(['已设 2 分钟后复查，请稍候。'])

    // Timer wakes the turn and decides silence is appropriate -> wait note must NOT leak
    tracker.onEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 3,
        message: { content: [{ type: 'text', text: '<no_reply/>' }] },
      },
    } as unknown as SessionEvent)

    expect(tracker.result()).toBe('<no_reply/>')
  })
})

describe('TurnStreamCollector adversarial boundary tests', () => {
  it('deduplicates same-seq snapshot/live boundary events with zero duplicate intermediate, seq, or CoT dispatches', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let bucket = listeners.get(name)
        if (!bucket) {
          bucket = new Set()
          listeners.set(name, bucket)
        }
        bucket.add(fn)
        return () => {
          bucket!.delete(fn)
        }
      },
    } as unknown as Context

    const emitSession = (session: Session, ev: unknown) => {
      for (const fn of [...(listeners.get('session/event') ?? [])]) {
        fn(session, ev)
      }
    }

    const snapTurnStart = { seq: 1, type: 'turn/start', data: { turn: 3 } }
    const snapUserMsg = {
      seq: 2,
      type: 'user/message',
      data: { id: 'u-boundary-1', source: { kind: 'user' } },
    }
    const snapCommentary = {
      seq: 3,
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 1,
        message: {
          content: [
            { type: 'text', text: '步骤 1（快照内）' },
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
          ],
        },
      },
    }
    const snapToolCall = {
      seq: 4,
      type: 'tool/call',
      data: { turn: 3, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
    }

    const session = {
      id: 'sess-boundary-dedup',
      snapshotEvents() {
        // Simulate live events racing in DURING snapshot scan (buffered by TurnStreamCollector):
        // - seq 3: cloned object with distinct reference (must dedupe by seq)
        // - seq 4: identical object reference (must dedupe by ref + seq)
        // - seq 5: genuine new live tool/result
        emitSession(session as unknown as Session, {
          seq: 3,
          type: 'assistant/message',
          data: {
            turn: 3,
            step: 1,
            message: {
              content: [
                { type: 'text', text: '步骤 1（快照内）' },
                { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
              ],
            },
          },
        })
        emitSession(session as unknown as Session, snapToolCall)
        emitSession(session as unknown as Session, {
          seq: 5,
          type: 'tool/result',
          data: {
            turn: 3,
            step: 1,
            message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok-1' }] },
          },
        })
        return [snapTurnStart, snapUserMsg, snapCommentary, snapToolCall] as unknown as SessionEvent[]
      },
    } as unknown as Session

    const agent = {
      session,
      status: 'running',
    } as unknown as Agent

    const intermediates: string[] = []
    const seenSeqs: number[] = []
    const cotEvents: Array<{ type: string; text?: string; callId?: string }> = []

    const pending = reattachTurnAndCollectReply(ctx, agent, {
      targetTurn: 3,
      expectedUserMessageId: 'u-boundary-1',
      onIntermediate: (text) => {
        intermediates.push(text)
      },
      onEventSeq: (seq) => {
        seenSeqs.push(seq)
      },
      onCotEvent: (ev) => {
        cotEvents.push({
          type: ev.type,
          ...('text' in ev ? { text: ev.text } : {}),
          ...('callId' in ev ? { callId: ev.callId } : {}),
        })
      },
    })

    // Emit duplicate seq 5 after buffering switched to live streaming — must be ignored.
    emitSession(session, {
      seq: 5,
      type: 'tool/result',
      data: {
        turn: 3,
        step: 1,
        message: { toolCallId: 'c1', content: [{ type: 'text', text: 'dup-5' }] },
      },
    })
    emitSession(session, {
      seq: 6,
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 2,
        message: {
          content: [
            { type: 'text', text: '步骤 2（实时）' },
            { type: 'tool-call', id: 'c2', name: 'bash', arguments: '{}' },
          ],
        },
      },
    })
    emitSession(session, {
      seq: 7,
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 3,
        message: { content: [{ type: 'text', text: '边界去重最终结论' }] },
      },
    })
    emitSession(session, {
      seq: 8,
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'completed' } },
    })

    const result = await pending
    expect(result).toEqual({
      outcome: 'completed',
      replyText: '边界去重最终结论',
      turn: 3,
      silencedByTool: false,
    })
    expect(intermediates).toEqual(['步骤 1（快照内）', '步骤 2（实时）'])
    expect(seenSeqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    // CoT must only fire for live events (seq >= 5), never for replayed snapshot events or duplicates.
    expect(cotEvents).toEqual([
      { type: 'tool-result', callId: 'c1' },
      { type: 'commentary-text', text: '步骤 2（实时）' },
    ])
    expect(listeners.get('session/event')?.size ?? 0).toBe(0)
    expect(listeners.get('agent/assistant-stream')?.size ?? 0).toBe(0)
  })

  it('aborts immediately when cancelSignal fires during flushing and releases 100% of listeners, effects, timers, and turn claims', async () => {
    const activeListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    let activeEffects = 0
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let bucket = activeListeners.get(name)
        if (!bucket) {
          bucket = new Set()
          activeListeners.set(name, bucket)
        }
        bucket.add(fn)
        return () => {
          bucket!.delete(fn)
        }
      },
      effect(factory: () => () => void) {
        const teardown = factory()
        activeEffects += 1
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          activeEffects -= 1
          teardown()
        }
      },
    } as unknown as Context

    const session = { id: 'sess-cancel-flushing' } as Session
    const emit = (ev: unknown) => {
      for (const fn of [...(activeListeners.get('session/event') ?? [])]) {
        fn(session, ev)
      }
    }

    const shutdownCtrl = new AbortController()
    const cancelCtrl = new AbortController()
    const addShutdownSpy = vi.spyOn(shutdownCtrl.signal, 'addEventListener')
    const removeShutdownSpy = vi.spyOn(shutdownCtrl.signal, 'removeEventListener')
    const addCancelSpy = vi.spyOn(cancelCtrl.signal, 'addEventListener')
    const removeCancelSpy = vi.spyOn(cancelCtrl.signal, 'removeEventListener')

    let unblockFirstIntermediate!: () => void
    const firstIntermediateBlocked = new Promise<void>((resolve) => {
      unblockFirstIntermediate = resolve
    })
    const dispatchedIntermediates: string[] = []
    let cancelCalls = 0

    const agent = {
      session,
      cancel() {
        cancelCalls += 1
      },
      followup(msg: { id?: string }) {
        emit({ seq: 1, type: 'turn/start', data: { turn: 1 } })
        emit({ seq: 2, type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
        emit({
          seq: 3,
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: {
              content: [
                { type: 'text', text: '阻塞中的中间消息 1' },
                { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
              ],
            },
          },
        })
        emit({
          seq: 4,
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 2,
            message: {
              content: [
                { type: 'text', text: '排队中的中间消息 2' },
                { type: 'tool-call', id: 'c2', name: 'bash', arguments: '{}' },
              ],
            },
          },
        })
        emit({
          seq: 5,
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 3,
            message: { content: [{ type: 'text', text: '最终回复（应被撤回取消）' }] },
          },
        })
        // Turn completes while intermediate #1 is still awaiting `firstIntermediateBlocked` -> collector enters `flushing`.
        emit({ seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent

    const runPromise = runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: 'go' }], {
      signal: shutdownCtrl.signal,
      cancelSignal: cancelCtrl.signal,
      onCotEvent: () => {},
      onIntermediate: async (text) => {
        dispatchedIntermediates.push(text)
        if (text === '阻塞中的中间消息 1') {
          await firstIntermediateBlocked
        }
      },
    })

    await Promise.resolve()
    // Collector is in `flushing`: stream listeners, effect, and shutdown signal are already detached,
    // while cancelSignal stays armed until settled.
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)
    expect(activeListeners.get('agent/assistant-stream')?.size ?? 0).toBe(0)
    expect(activeEffects).toBe(0)
    expect(addShutdownSpy).toHaveBeenCalledTimes(1)
    expect(removeShutdownSpy).toHaveBeenCalledTimes(1)
    expect(addCancelSpy).toHaveBeenCalledTimes(1)
    expect(removeCancelSpy).toHaveBeenCalledTimes(0)

    // Fire cancelSignal BEFORE unblocking intermediate #1 -> must reject immediately!
    cancelCtrl.abort(new TurnAbortedError('recalled', '消息在 flushing 阶段被撤回'))
    await expect(runPromise).rejects.toMatchObject({
      name: 'TurnAbortedError',
      kind: 'recalled',
      message: '消息在 flushing 阶段被撤回',
    })

    // 100% listener cleanup & no redundant agent.cancel after turn/end.
    expect(removeCancelSpy).toHaveBeenCalledTimes(1)
    expect(cancelCalls).toBe(0)

    // Unblock intermediate #1 and confirm queued intermediate #2 is skipped because turn was cancelled.
    unblockFirstIntermediate()
    await Promise.resolve()
    await Promise.resolve()
    expect(dispatchedIntermediates).toEqual(['阻塞中的中间消息 1'])

    // Verify the session turn claim was cleanly released by running another turn on the same (sessionId, turn=1).
    const retryAgent = {
      session,
      followup(msg: { id?: string }) {
        emit({ seq: 10, type: 'turn/start', data: { turn: 1 } })
        emit({ seq: 11, type: 'user/message', data: { id: msg.id, source: { kind: 'user' } } })
        emit({
          seq: 12,
          type: 'assistant/message',
          data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '新轮次正常完成' }] } },
        })
        emit({ seq: 13, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      },
    } as unknown as Agent
    await expect(
      runTurnAndCollectReply(ctx, retryAgent, [{ type: 'text', text: 'next' }]),
    ).resolves.toBe('新轮次正常完成')
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)
    expect(activeEffects).toBe(0)
  })

  it('aborts reattachTurnAndCollectReply immediately when cancelSignal fires during flushing and cleans up listeners', async () => {
    const activeListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let bucket = activeListeners.get(name)
        if (!bucket) {
          bucket = new Set()
          activeListeners.set(name, bucket)
        }
        bucket.add(fn)
        return () => {
          bucket!.delete(fn)
        }
      },
    } as unknown as Context

    const cancelCtrl = new AbortController()
    const removeCancelSpy = vi.spyOn(cancelCtrl.signal, 'removeEventListener')
    let unblockIntermediate!: () => void
    const intermediateGate = new Promise<void>((resolve) => {
      unblockIntermediate = resolve
    })

    const session = {
      id: 'sess-reattach-cancel-flushing',
      snapshotEvents: () =>
        [
          { seq: 1, type: 'turn/start', data: { turn: 4 } },
          { seq: 2, type: 'user/message', data: { id: 'u-rcf', source: { kind: 'user' } } },
          {
            seq: 3,
            type: 'assistant/message',
            data: {
              turn: 4,
              step: 1,
              message: {
                content: [
                  { type: 'text', text: '重放期中间消息' },
                  { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
                ],
              },
            },
          },
          {
            seq: 4,
            type: 'assistant/message',
            data: { turn: 4, step: 2, message: { content: [{ type: 'text', text: '终态回复' }] } },
          },
          { seq: 5, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
        ] as unknown as SessionEvent[],
    } as unknown as Session

    const reattachPromise = reattachTurnAndCollectReply(
      ctx,
      { session, status: 'idle' } as unknown as Agent,
      {
        targetTurn: 4,
        expectedUserMessageId: 'u-rcf',
        cancelSignal: cancelCtrl.signal,
        onIntermediate: async () => {
          await intermediateGate
        },
      },
    )

    await Promise.resolve()
    cancelCtrl.abort(new TurnAbortedError('recalled', 'reattach flushing cancelled'))
    await expect(reattachPromise).rejects.toMatchObject({
      name: 'TurnAbortedError',
      kind: 'recalled',
    })
    expect(removeCancelSpy).toHaveBeenCalledTimes(1)
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)
    unblockIntermediate()
  })

  it('does not pollute dedupe watermarks before turn binding when snapshot initially only has turn/start and live user/assistant/turn/end arrive before unboundTimeoutMs', async () => {
    const activeListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let bucket = activeListeners.get(name)
        if (!bucket) {
          bucket = new Set()
          activeListeners.set(name, bucket)
        }
        bucket.add(fn)
        return () => {
          bucket!.delete(fn)
        }
      },
    } as unknown as Context

    const emitSession = (session: Session, ev: unknown) => {
      for (const fn of [...(activeListeners.get('session/event') ?? [])]) {
        fn(session, ev)
      }
    }

    // Snapshot starts right after `turn/start` landed, BEFORE `user/message` was persisted.
    const snapshot: unknown[] = [{ seq: 10, type: 'turn/start', data: { turn: 3 } }]
    const session = {
      id: 'sess-unbound-seq-pollute',
      snapshotEvents: () => snapshot as unknown as SessionEvent[],
    } as unknown as Session

    const agent = {
      session,
      status: 'running',
    } as unknown as Agent & { status: string }

    const seenSeqs: number[] = []
    const reattachPromise = reattachTurnAndCollectReply(ctx, agent, {
      expectedUserMessageId: 'u-reattach-gap',
      unboundTimeoutMs: 60,
      idleGraceMs: 60,
      onEventSeq: (seq) => seenSeqs.push(seq),
    })

    // Live events arrive (exact same object references appended to snapshot) while collector is still unbound.
    // Neither `processedRefs` nor `maxProcessedSeq` may be polluted by these pre-bind events.
    const userMsgEv = {
      seq: 11,
      type: 'user/message',
      data: { id: 'u-reattach-gap', source: { kind: 'user' } },
    }
    const assistantEv = {
      seq: 12,
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 1,
        message: { content: [{ type: 'text', text: '热更交界完整回复' }] },
      },
    }
    const turnEndEv = {
      seq: 13,
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'completed' } },
    }
    for (const ev of [userMsgEv, assistantEv, turnEndEv]) {
      snapshot.push(ev)
      emitSession(session, ev)
    }
    agent.status = 'idle'

    const result = await reattachPromise
    expect(result).toEqual({
      outcome: 'completed',
      replyText: '热更交界完整回复',
      turn: 3,
      silencedByTool: false,
    })
    expect(seenSeqs).toEqual([10, 11, 12, 13])
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)
  })

  it('arms idleGraceMs and settles not_found while releasing turn claim when unboundTimeoutMs binds an unfinished turn on an idle agent', async () => {
    const activeListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let bucket = activeListeners.get(name)
        if (!bucket) {
          bucket = new Set()
          activeListeners.set(name, bucket)
        }
        bucket.add(fn)
        return () => {
          bucket!.delete(fn)
        }
      },
    } as unknown as Context

    const emitSession = (session: Session, ev: unknown) => {
      for (const fn of [...(activeListeners.get('session/event') ?? [])]) {
        fn(session, ev)
      }
    }

    const snapshot: unknown[] = [{ seq: 20, type: 'turn/start', data: { turn: 5 } }]
    const session = {
      id: 'sess-retry-loc-idle-grace',
      snapshotEvents: () => snapshot as unknown as SessionEvent[],
    } as unknown as Session

    const agent = {
      session,
      status: 'running',
    } as unknown as Agent & { status: string }

    const reattachPromise = reattachTurnAndCollectReply(ctx, agent, {
      expectedUserMessageId: 'u-retry-idle',
      unboundTimeoutMs: 50,
      idleGraceMs: 50,
    })

    // User + partial assistant land without `turn/end`, then agent becomes idle before secondary bind.
    const userMsgEv = {
      seq: 21,
      type: 'user/message',
      data: { id: 'u-retry-idle', source: { kind: 'user' } },
    }
    const partialAssistantEv = {
      seq: 22,
      type: 'assistant/message',
      data: {
        turn: 5,
        step: 1,
        message: { content: [{ type: 'text', text: '未完结半截内容' }] },
      },
    }
    for (const ev of [userMsgEv, partialAssistantEv]) {
      snapshot.push(ev)
      emitSession(session, ev)
    }
    agent.status = 'idle'

    // Must NOT hang; unboundTimeoutMs binds turn=5 -> sees idle -> arms idleGraceMs -> settles not_found.
    const result = await reattachPromise
    expect(result).toEqual({
      outcome: 'not_found',
      replyText: '',
    })
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)

    // Verify (sessionId, turn=5) claim was 100% released by immediately reattaching to turn=5 after turn/end lands.
    snapshot.push({
      seq: 23,
      type: 'turn/end',
      data: { turn: 5, reason: { kind: 'completed' } },
    })
    const reclaimed = await reattachTurnAndCollectReply(ctx, agent, {
      targetTurn: 5,
      expectedUserMessageId: 'u-retry-idle',
    })
    expect(reclaimed).toEqual({
      outcome: 'completed',
      replyText: '未完结半截内容',
      turn: 5,
      silencedByTool: false,
    })
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)
  })

  it('resets processedRefs and maxProcessedSeq when releasing a mismatched foreign turn so subsequent snapshot recovery is never blocked', async () => {
    const activeListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let bucket = activeListeners.get(name)
        if (!bucket) {
          bucket = new Set()
          activeListeners.set(name, bucket)
        }
        bucket.add(fn)
        return () => {
          bucket!.delete(fn)
        }
      },
    } as unknown as Context

    const emitSession = (session: Session, ev: unknown) => {
      for (const fn of [...(activeListeners.get('session/event') ?? [])]) {
        fn(session, ev)
      }
    }

    const snapshot: unknown[] = [{ seq: 10, type: 'turn/start', data: { turn: 3 } }]
    const session = {
      id: 'sess-foreign-release-reset',
      snapshotEvents: () => snapshot as unknown as SessionEvent[],
    } as unknown as Session

    const agent = {
      session,
      status: 'running',
    } as unknown as Agent & { status: string }

    const reattachPromise = reattachTurnAndCollectReply(ctx, agent, {
      expectedUserMessageId: 'u-ours',
      unboundTimeoutMs: 60,
      idleGraceMs: 60,
    })

    // A foreign turn (higher seq 30/31) temporarily claims then mismatches -> must reset dedupe state.
    emitSession(session, { seq: 30, type: 'turn/start', data: { turn: 9 } })
    emitSession(session, {
      seq: 31,
      type: 'user/message',
      data: { id: 'u-foreign', source: { kind: 'user' } },
    })

    // Meanwhile our actual turn (seq 10..13 < 30!) finishes in snapshot before unboundTimeoutMs.
    snapshot.push(
      { seq: 11, type: 'user/message', data: { id: 'u-ours', source: { kind: 'user' } } },
      {
        seq: 12,
        type: 'assistant/message',
        data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: '异回合释放后恢复成功' }] } },
      },
      { seq: 13, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
    )
    agent.status = 'idle'

    const result = await reattachPromise
    expect(result).toEqual({
      outcome: 'completed',
      replyText: '异回合释放后恢复成功',
      turn: 3,
      silencedByTool: false,
    })
    expect(activeListeners.get('session/event')?.size ?? 0).toBe(0)
  })
})
