import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MAX_PROGRAM_ANSWER } from '@workmate/apps'
import { describe, expect, it, vi } from 'vitest'
import type { AssistantTextDelta } from '../src/assistant-text-stream.js'
import { reattachTurnAndCollectReply, runTurnAndCollectReply, type RunTurnOptions } from '../src/turn-runner.js'

const stream = 'agent/assistant-stream'
const turn = 4
const id = 'test-session'
const initial = [
  { type: 'turn/start', data: { turn } },
  { type: 'step/start', data: { turn, step: 1 } },
  { type: 'user/message', data: { id: 'prompt' } },
]

function host() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const ctx = {
    on(name: string, fn: (...args: unknown[]) => void) {
      const bucket = listeners.get(name) ?? new Set()
      listeners.set(name, bucket)
      bucket.add(fn)
      return () => bucket.delete(fn)
    },
  } as unknown as Context
  const emit = (name: string, ...args: unknown[]) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }
  const session = { id, snapshotEvents: () => initial }
  const event = (type: string, data: object = {}) => emit('session/event', session, { type, data: { turn, step: 1, ...data } })
  const agent = {
    session, status: 'running', cancel: vi.fn(),
    followup() { for (const entry of initial) event(entry.type, entry.data) },
  } as unknown as Agent
  const updates: AssistantTextDelta[] = []
  let revision = 0
  function send(frame: object, sessionId = id) {
    emit(stream, { agent: { session: { id: sessionId } }, frame: { revision: ++revision, ...frame } })
  }
  const start = (attemptId = 'first', step = 1) => send({ type: 'start', attemptId, turn, step })
  const chunk = (index: number, value: object, attemptId = 'first') => send({ type: 'chunk', index, attemptId, chunk: value })
  const delta = (index: number, text: string, block = 0, attemptId?: string) =>
    chunk(index, { type: 'text-delta', index: block, text }, attemptId)
  const finish = () => {
    event('assistant/message', { message: { content: [{ type: 'text', text: 'final' }] } })
    event('turn/end', { reason: { kind: 'completed' } })
  }
  const collect = (update: AssistantTextDelta) => updates.push(update)
  return {
    event, send, start, chunk, delta, finish, updates, agent,
    run: (options: RunTurnOptions = {}) => runTurnAndCollectReply(ctx, agent, [], { onAssistantTextDelta: collect, ...options }),
    resume: () => reattachTurnAndCollectReply(ctx, agent, { targetTurn: turn, onAssistantTextDelta: collect }),
    count: () => listeners.get(stream)?.size ?? 0,
  }
}

describe('independent assistant text stream', () => {
  it('does not attach a stream when neither consumer is enabled', async () => {
    const h = host()
    const result = h.run({ onAssistantTextDelta: undefined })
    expect(h.count()).toBe(0)
    h.finish()
    expect(await result).toBe('final')
  })

  it('tracks ordered text alone, corrects full blocks and ignores a matching block-end', async () => {
    const h = host()
    const result = h.run()
    expect(h.count()).toBe(1)
    h.start()
    h.chunk(0, { type: 'block-start', index: 0, blockType: 'reasoning' })
    h.chunk(1, { type: 'reasoning-delta', index: 0, text: 'not-for-preview' })
    h.chunk(2, { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'not-for-preview' } })
    h.chunk(3, { type: 'block-start', index: 1, blockType: 'text' })
    h.delta(4, 'A', 1)
    h.delta(5, 'B', 1)
    h.chunk(6, { type: 'block-end', index: 1, block: { type: 'text', text: 'AB' } })
    h.delta(7, 'C', 2)
    h.chunk(8, { type: 'block-end', index: 2, block: { type: 'text', text: 'correct' } })
    expect(h.updates.map(u => u.text)).toEqual(['A', 'AB', 'AB\nC', 'AB\ncorrect'])
    expect(h.updates.at(-1)).toMatchObject({ sessionId: id, turn, step: 1, attemptId: 'first', frameIndex: 8, blockIndex: 2 })
    h.finish()
    expect(await result).toBe('final')
    expect(h.count()).toBe(0)
    expect(h.updates[0]!.signal.aborted).toBe(true)
  })

  it('shares one subscription with CoT, while a gap stops only preview and final delivery still succeeds', async () => {
    const h = host()
    const onCotEvent = vi.fn()
    const result = h.run({ onCotEvent })
    expect(h.count()).toBe(1)
    h.start()
    h.delta(0, 'prefix')
    h.delta(2, 'gap')
    h.delta(1, 'late')
    h.chunk(3, { type: 'reasoning-delta', index: 1, text: 'reason' })
    expect(h.updates.map(u => u.text)).toEqual(['prefix'])
    expect(h.updates[0]!.signal.aborted).toBe(true)
    expect(onCotEvent.mock.calls).toEqual([[{ type: 'reasoning-delta', text: 'reason', stepKey: 'turn:4:step:1', blockKey: 'first:1' }]])
    h.finish()
    expect(await result).toBe('final')
    expect(h.count()).toBe(0)
  })

  it.each(['skip', 'rewind', 'repeat', 'closed', 'tool', 'overflow', 'abandoned', 'interrupted'])('fails closed on %s', async cause => {
    const h = host()
    const result = h.run()
    h.start()
    h.delta(0, 'start')
    if (cause === 'skip') h.delta(1, 'gap', 2)
    if (cause === 'rewind') { h.delta(1, 'next', 1); h.delta(2, 'late') }
    if (cause === 'repeat') h.delta(0, 'duplicate')
    if (cause === 'closed') {
      h.chunk(1, { type: 'block-end', index: 0, block: { type: 'text', text: 'start' } })
      h.delta(2, 'late')
    }
    if (cause === 'tool') h.chunk(1, { type: 'block-start', index: 1, blockType: 'tool-call' })
    if (cause === 'overflow') h.delta(1, '文'.repeat(Math.ceil(MAX_PROGRAM_ANSWER / 3)))
    if (cause === 'abandoned') h.send({ type: 'end', attemptId: 'first', index: 1, outcome: { kind: 'abandoned' } })
    if (cause === 'interrupted') h.event('assistant/message', { interrupted: true, message: { content: [] } })
    expect(h.updates[0]!.signal.aborted).toBe(true)
    h.delta(3, 'late')
    expect(h.updates.map(u => u.text)).toEqual(cause === 'rewind' ? ['start', 'start\nnext'] : ['start'])
    h.finish()
    expect(await result).toBe('final')
  })

  it.each(['assistant/attempt', 'llm/retry', 'llm/retry-started', 'user/message', 'tool/call', 'step/start'])(
    'invalidates immediately on %s and ignores late, foreign and unbound attempts on reattach', async type => {
      const h = host()
      const result = h.resume()
      h.start()
      h.delta(0, 'before')
      h.event(type, { ...(type === 'step/start' && { step: 2 }) })
      expect(h.updates[0]!.signal.aborted).toBe(true)
      h.delta(1, 'late')
      const step = type === 'step/start' ? 2 : 1
      h.start('second', step)
      h.send({ type: 'start', turn, step, attemptId: 'first', revision: 1 })
      h.send({ type: 'start', turn: turn + 1, step, attemptId: 'foreign' })
      h.send({ type: 'start', turn, step, attemptId: 'foreign' }, 'other')
      h.send({ type: 'start', turn, step: step + 1, attemptId: 'foreign' })
      h.delta(0, 'stale', 0)
      h.delta(0, 'after', 0, 'second')
      expect(h.updates.map(u => u.text)).toEqual(['before', 'after'])
      expect(h.updates[1]!.signal.aborted).toBe(false)
      h.finish()
      expect(await result).toMatchObject({ outcome: 'completed', replyText: 'final' })
    },
  )

  it('never lets a delayed start from a closed step or abandoned attempt displace the current one', async () => {
    const h = host()
    const result = h.run()
    h.start()
    h.delta(0, 'first')
    h.event('step/end')
    h.start('late')
    h.delta(0, 'ignored', 0, 'late')
    h.event('step/start', { step: 2 })
    h.start('abandoned', 2)
    h.delta(0, 'second', 0, 'abandoned')
    h.event('llm/retry', { step: 2 })
    h.start('current', 2)
    h.delta(0, 'third', 0, 'current')
    h.event('step/start', { step: 1 })
    h.start('stale', 1)
    h.start('abandoned', 2)
    h.delta(0, 'ignored', 0, 'abandoned')
    h.delta(1, '!', 0, 'current')
    expect(h.updates.map(u => u.text)).toEqual(['first', 'second', 'third', 'third!'])
    h.finish()
    expect(await result).toBe('final')
  })

  it('invalidates before cancellation acknowledgement and ignores late frames', async () => {
    const h = host()
    const cancel = new AbortController()
    const result = h.run({ cancelSignal: cancel.signal })
    h.start()
    h.delta(0, 'preview')
    cancel.abort()
    expect(h.updates[0]!.signal.aborted).toBe(true)
    h.delta(1, 'late')
    expect(h.updates).toHaveLength(1)
    h.finish()
    await expect(result).rejects.toMatchObject({ name: 'TurnAbortedError' })
    expect(h.count()).toBe(0)
  })
})
