import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type LlmAttemptId } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { ExternalStepRecorder } from '../src/step-recorder.js'

interface RecordedEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly options?: Record<string, unknown>
}

function createFakeSession(): { session: Session; events: RecordedEvent[] } {
  const events: RecordedEvent[] = []
  const session = {
    append(type: string, data: Record<string, unknown>, options?: Record<string, unknown>) {
      const rec: RecordedEvent = { seq: events.length, type, data, options }
      events.push(rec)
      return rec
    },
  } as unknown as Session
  return { session, events }
}

describe('ExternalStepRecorder', () => {
  it('emits strictly paired step/assistant/tool/result/step_end events across multi-step tool flow', () => {
    const { session, events } = createFakeSession()
    const streamTypes: string[] = []
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a1',
      session,
      emitter: { emitStream: (ev) => streamTypes.push(ev.type) },
      turn: 1,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'reasoning-delta', text: 'Plan: run echo' })
    recorder.handleEvent({ type: 'text-delta', text: 'Running command...' })
    recorder.handleEvent({
      type: 'tool-start',
      callId: 'call_1',
      name: 'bash',
      arguments: '{"command":"echo ok","description":"echo ok"}',
    })
    recorder.handleEvent({
      type: 'tool-complete',
      callId: 'call_1',
      name: 'bash',
      output: 'ok',
      isError: false,
      meta: { cwd: '/repo', ignoredUndefined: undefined },
    })
    recorder.handleEvent({ type: 'usage', usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 } })
    recorder.handleEvent({ type: 'text-delta', text: 'Output was ok.' })
    recorder.finish(false)

    expect(events.map((e) => e.type)).toEqual([
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
    ])

    // Verify assistant/message carries model source (required by DSH v4 cold-read validator)
    const msg1 = events[1]!.data.message as { source: Record<string, unknown>; content: unknown[] }
    expect(msg1.source).toEqual({ kind: 'model', provider: 'codex-cli', model: 'gpt-6.1-sol' })
    expect(msg1.content.map((b) => (b as { type: string }).type)).toEqual([
      'reasoning',
      'text',
      'tool-call',
    ])

    // Verify tool/call arguments match advertised tool-call block identically
    const toolCallBlock = msg1.content[2] as { id: string; name: string; arguments: string }
    expect(events[2]!.data).toMatchObject({
      turn: 1,
      step: 1,
      callId: toolCallBlock.id,
      name: toolCallBlock.name,
      arguments: toolCallBlock.arguments,
    })

    // Verify tool/result preserves JSON-sanitized presentation metadata
    expect(events[3]!.data.meta).toEqual({ cwd: '/repo' })

    // Verify step 2 final assistant message has usage attached
    expect(events[5]!.data).toEqual({ turn: 1, step: 2 })
    expect(events[6]!.data.usage).toEqual({ inputTokens: 50, outputTokens: 15, totalTokens: 65 })
    expect(streamTypes).toContain('start')
    expect(streamTypes).toContain('chunk')
    expect(streamTypes).toContain('end')
  })

  it('closes dangling tools with error tool/result when interrupted mid-execution', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a2',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon-xhigh',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({
      type: 'tool-start',
      callId: 'tc_orphan',
      name: 'run_command',
      arguments: '{"cmd":"sleep 999"}',
    })
    recorder.finish(true, 'User cancelled')

    expect(events.map((e) => e.type)).toEqual([
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
    ])
    expect(events[3]!.data.error).toEqual({ name: 'ExternalToolError', code: 'EXECUTION_FAILED' })
  })

  it('splits consecutive agentMessage items into distinct text blocks on message-start', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a3',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'message-start', itemId: 'msg_1', phase: 'commentary' })
    recorder.handleEvent({ type: 'text-delta', text: '先整理一下结论。' })
    recorder.handleEvent({ type: 'message-start', itemId: 'msg_2', phase: 'final_answer' })
    recorder.handleEvent({ type: 'text-delta', text: '最终答复。' })
    recorder.finish(false)

    const assistantEvent = events.find((e) => e.type === 'assistant/message')!
    const msg = assistantEvent.data.message as { content: Array<{ type: string; text: string }> }
    expect(msg.content).toEqual([
      { type: 'text', text: '先整理一下结论。' },
      { type: 'text', text: '最终答复。' },
    ])
  })

  it('normalizes local file:// markdown links across streaming chunks so stream deltas match persisted blocks', () => {
    const { session, events } = createFakeSession()
    const streamedText: string[] = []
    const streamedReasoning: string[] = []
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a4',
      session,
      emitter: {
        emitStream: (ev) => {
          if (ev.type !== 'chunk') return
          if (ev.chunk.type === 'text-delta') streamedText.push(ev.chunk.text)
          if (ev.chunk.type === 'reasoning-delta') streamedReasoning.push(ev.chunk.text)
        },
      },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    for (const piece of ['Check [plan.md](fi', 'le:///Users/demo/plan.md#L3)']) {
      recorder.handleEvent({ type: 'reasoning-delta', text: piece })
    }
    const rawReply =
      'Updated [MemoryView.tsx](file:///Users/demo/repo/MemoryView.tsx#L10-L20) and kept `[raw](file:///Users/demo/raw.ts)`.'
    for (let i = 0; i < rawReply.length; i += 4) {
      recorder.handleEvent({ type: 'text-delta', text: rawReply.slice(i, i + 4) })
    }
    recorder.finish(false)

    const expectedReasoning = 'Check [plan.md](/Users/demo/plan.md#L3)'
    const expectedText =
      'Updated [MemoryView.tsx](/Users/demo/repo/MemoryView.tsx#L10-L20) and kept `[raw](file:///Users/demo/raw.ts)`.'

    expect(streamedReasoning.join('')).toBe(expectedReasoning)
    expect(streamedText.join('')).toBe(expectedText)

    const assistantEvent = events.find((e) => e.type === 'assistant/message')!
    const msg = assistantEvent.data.message as { content: Array<{ type: string; text: string }> }
    expect(msg.content).toEqual([
      { type: 'reasoning', text: expectedReasoning },
      { type: 'text', text: expectedText },
    ])
  })

  it('flushes buffered incomplete link tail cleanly when aborted mid-stream', () => {
    const { session, events } = createFakeSession()
    const streamedText: string[] = []
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a5',
      session,
      emitter: {
        emitStream: (ev) => {
          if (ev.type === 'chunk' && ev.chunk.type === 'text-delta') {
            streamedText.push(ev.chunk.text)
          }
        },
      },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'text-delta', text: 'Inspect [MemoryView.tsx](file:///Users/demo/Mem' })
    recorder.finish(true, 'Aborted by user')

    const expectedText = 'Inspect [MemoryView.tsx](file:///Users/demo/Mem'
    expect(streamedText.join('')).toBe(expectedText)
    const assistantEvent = events.find((e) => e.type === 'assistant/message')!
    const msg = assistantEvent.data.message as { content: Array<{ type: string; text: string }> }
    expect(msg.content).toEqual([{ type: 'text', text: expectedText }])
  })

  it('consumes pending usage at most once across parallel tool calls and ignores context-usage snapshots', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a6',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    // Mid-turn ACP usage_update snapshots must never be persisted as billable step usage
    recorder.handleEvent({ type: 'context-usage', used: 350_000, size: 1_048_576 })
    recorder.handleEvent({ type: 'reasoning-delta', text: 'Inspect files' })
    recorder.handleEvent({ type: 'tool-start', callId: 'c1', name: 'read', arguments: '{}' })
    recorder.handleEvent({ type: 'tool-start', callId: 'c2', name: 'read', arguments: '{}' })
    recorder.handleEvent({ type: 'tool-complete', callId: 'c1', name: 'read', output: 'a', isError: false })
    recorder.handleEvent({ type: 'tool-complete', callId: 'c2', name: 'read', output: 'b', isError: false })
    recorder.handleEvent({ type: 'context-usage', used: 390_000, size: 1_048_576 })
    // Authoritative turn-end usage (already disjoint: 199_015 + 1_153_637 + 22_416 = 1_375_068)
    recorder.handleEvent({ type: 'text-delta', text: 'All done.' })
    recorder.handleEvent({
      type: 'usage',
      usage: {
        inputTokens: 199_015,
        outputTokens: 22_416,
        cacheReadTokens: 1_153_637,
        cacheWriteTokens: 0,
        totalTokens: 1_375_068,
      },
    })
    recorder.finish(false)

    const assistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(assistantMsgs).toHaveLength(3)
    expect(assistantMsgs[0]!.data.usage).toBeUndefined()
    expect(assistantMsgs[1]!.data.usage).toBeUndefined()
    expect(assistantMsgs[2]!.data.usage).toEqual({
      inputTokens: 199_015,
      outputTokens: 22_416,
      cacheReadTokens: 1_153_637,
      cacheWriteTokens: 0,
      totalTokens: 1_375_068,
    })
  })

  it('normalizes inclusive provider usage to disjoint uncached inputTokens and never repeats usage across subsequent tool commits', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a7',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    // Codex reports inputTokens inclusive of cacheRead + cacheWrite (37_642 + 233 === 37_875)
    recorder.handleEvent({
      type: 'usage',
      usage: {
        inputTokens: 37_642,
        outputTokens: 233,
        cacheReadTokens: 25_574,
        cacheWriteTokens: 12_065,
        totalTokens: 37_875,
      },
    })
    recorder.handleEvent({ type: 'tool-start', callId: 't1', name: 'bash', arguments: '{}' })
    recorder.handleEvent({ type: 'tool-start', callId: 't2', name: 'bash', arguments: '{}' })
    recorder.handleEvent({ type: 'tool-start', callId: 't3', name: 'bash', arguments: '{}' })
    recorder.handleEvent({ type: 'tool-complete', callId: 't1', name: 'bash', output: '1', isError: false })
    recorder.handleEvent({ type: 'tool-complete', callId: 't2', name: 'bash', output: '2', isError: false })
    recorder.handleEvent({ type: 'tool-complete', callId: 't3', name: 'bash', output: '3', isError: false })
    recorder.handleEvent({ type: 'text-delta', text: 'Finished.' })
    recorder.finish(false)

    const assistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(assistantMsgs).toHaveLength(4)
    // Only the first commit consumes the usage, with inputTokens normalized to uncached (37_642 - 37_639 = 3)
    expect(assistantMsgs[0]!.data.usage).toEqual({
      inputTokens: 3,
      outputTokens: 233,
      cacheReadTokens: 25_574,
      cacheWriteTokens: 12_065,
      totalTokens: 37_875,
    })
    expect(assistantMsgs[1]!.data.usage).toBeUndefined()
    expect(assistantMsgs[2]!.data.usage).toBeUndefined()
    expect(assistantMsgs[3]!.data.usage).toBeUndefined()
  })

  it('defers steered user/message while tools are open so assistant tool-call and tool/result remain paired', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_steer',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'tool-start', callId: 'c1', name: 'bash', arguments: '{"cmd":"sleep 2"}' })
    // Mid-turn steer while tool c1 is still executing
    recorder.recordSteeredUserMessages([
      createUserMessage({ content: [{ type: 'text', text: 'supplement during tool' }] }),
    ])
    // Must not interleave user/message before tool/result
    expect(events.some((e) => e.type === 'user/message')).toBe(false)

    recorder.handleEvent({ type: 'tool-complete', callId: 'c1', name: 'bash', output: 'done', isError: false })
    recorder.handleEvent({ type: 'text-delta', text: 'Final answer with supplement' })
    recorder.finish(false)

    const types = events.map((e) => e.type)
    const toolResultIdx = types.indexOf('tool/result')
    const stepEndAfterToolIdx = types.indexOf('step/end', toolResultIdx)
    const steeredUserIdx = types.indexOf('user/message')
    const finalAssistantIdx = types.lastIndexOf('assistant/message')
    expect(toolResultIdx).toBeGreaterThan(-1)
    expect(stepEndAfterToolIdx).toBeGreaterThan(toolResultIdx)
    expect(steeredUserIdx).toBeGreaterThan(stepEndAfterToolIdx)
    expect(finalAssistantIdx).toBeGreaterThan(steeredUserIdx)
  })

  it('accumulates consecutive usage events between commits without overwriting and flushes trailing usage on tool-only turns', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_usage_acc',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    // Tool-call step 1 commits before usage arrives (matches real Codex app-server timing)
    recorder.handleEvent({ type: 'tool-start', callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' })
    recorder.handleEvent({ type: 'tool-complete', callId: 'c1', name: 'bash', output: 'ok', isError: false })
    // Two consecutive model-step usage updates arrive before the next tool-start
    recorder.handleEvent({
      type: 'usage',
      usage: { inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 8_000, cacheWriteTokens: 1_900, totalTokens: 10_200 },
    })
    recorder.handleEvent({
      type: 'usage',
      usage: { inputTokens: 12_000, outputTokens: 300, cacheReadTokens: 10_000, cacheWriteTokens: 1_800, totalTokens: 12_300 },
    })
    // Tool-call step 2 consumes the merged usage of both earlier steps
    recorder.handleEvent({ type: 'tool-start', callId: 'c2', name: 'bash', arguments: '{"cmd":"pwd"}' })
    recorder.handleEvent({ type: 'tool-complete', callId: 'c2', name: 'bash', output: '/repo', isError: false })
    // Final usage arrives AFTER the last tool settled and turn ends without trailing text
    recorder.handleEvent({
      type: 'usage',
      usage: { inputTokens: 15_000, outputTokens: 100, cacheReadTokens: 14_000, cacheWriteTokens: 900, totalTokens: 15_100 },
    })
    recorder.finish(false)

    const assistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(assistantMsgs).toHaveLength(3)
    expect(assistantMsgs[0]!.data.usage).toBeUndefined()
    // Merged normalized disjoint usage: (100 + 200) input, (200 + 300) output, (8k + 10k) cacheRead, (1.9k + 1.8k) cacheWrite
    expect(assistantMsgs[1]!.data.usage).toEqual({
      inputTokens: 300,
      outputTokens: 500,
      cacheReadTokens: 18_000,
      cacheWriteTokens: 3_700,
      totalTokens: 22_500,
    })
    // Trailing usage flushed as empty-content DSH v4 usage carrier (no phantom visible text)
    const trailing = assistantMsgs[2]!
    expect((trailing.data.message as { content: unknown[] }).content).toEqual([])
    expect(trailing.data.interrupted).toBeUndefined()
    expect(trailing.data.usage).toEqual({
      inputTokens: 100,
      outputTokens: 100,
      cacheReadTokens: 14_000,
      cacheWriteTokens: 900,
      totalTokens: 15_100,
    })
    expect(recorder.usage).toEqual({
      inputTokens: 400,
      outputTokens: 600,
      cacheReadTokens: 32_000,
      cacheWriteTokens: 4_600,
      totalTokens: 37_600,
    })
  })

  it('closes dangling tools before opening a clean step to persist trailing usage on interruption', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_interrupt_usage',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'tool-start', callId: 'tc_1', name: 'bash', arguments: '{"cmd":"sleep 9"}' })
    recorder.handleEvent({
      type: 'usage',
      usage: { inputTokens: 50_000, outputTokens: 0, totalTokens: 50_000 },
    })
    recorder.finish(true, 'User cancelled')

    expect(events.map((e) => e.type)).toEqual([
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
    ])
    const trailing = events[6]!
    expect(trailing.data.usage).toEqual({ inputTokens: 50_000, outputTokens: 0, totalTokens: 50_000 })
    expect((trailing.data.message as { content: unknown[] }).content).toEqual([])
  })

  it('commits a completed standalone text reply before a wakeup reasoning+tool step instead of gluing them', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_wakeup_split',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
      postUsageSettleMs: 0,
      postUsageIdleSettleMs: 0,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'reasoning-delta', text: 'First pass complete' })
    recorder.handleEvent({ type: 'text-delta', text: '完整修复报告：已完成并合入主干。' })
    // Background task wakes up the same ACP turn with new reasoning + cleanup tool call
    recorder.handleEvent({ type: 'reasoning-delta', text: 'Remote branch deletion timed out; clean up now' })
    recorder.handleEvent({
      type: 'tool-start',
      callId: 'tc_cleanup',
      name: 'bash',
      arguments: '{"command":"git push origin --delete feat/demo"}',
    })
    recorder.handleEvent({
      type: 'tool-complete',
      callId: 'tc_cleanup',
      name: 'bash',
      output: 'deleted',
      isError: false,
    })
    recorder.handleEvent({ type: 'text-delta', text: '远端分支也已清理完毕。' })
    recorder.finish(false)

    const assistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(assistantMsgs).toHaveLength(3)

    const msg1Blocks = (assistantMsgs[0]!.data.message as { content: Array<{ type: string; text?: string }> }).content
    expect(msg1Blocks).toEqual([
      { type: 'reasoning', text: 'First pass complete' },
      { type: 'text', text: '完整修复报告：已完成并合入主干。' },
    ])

    const msg2Blocks = (assistantMsgs[1]!.data.message as { content: Array<{ type: string; text?: string; name?: string }> }).content
    expect(msg2Blocks.map((b) => b.type)).toEqual(['reasoning', 'tool-call'])

    const msg3Blocks = (assistantMsgs[2]!.data.message as { content: Array<{ type: string; text?: string }> }).content
    expect(msg3Blocks).toEqual([{ type: 'text', text: '远端分支也已清理完毕。' }])
  })

  it('flushes standalone stage reports after context-usage settle while background tools stay open, without splitting same-step text+tool calls', async () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_schedule_stage',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
      postUsageSettleMs: 25,
      postUsageIdleSettleMs: 80,
    })

    recorder.startInitialStep()
    // Step 1: same-step commentary text + usage_update + immediate tool-start (must stay glued!)
    recorder.handleEvent({ type: 'text-delta', text: '先启动定时等待。' })
    recorder.handleEvent({ type: 'context-usage', used: 1000, size: 100000 })
    recorder.handleEvent({
      type: 'tool-start',
      callId: 'tc_sched',
      name: 'schedule',
      arguments: '{"DurationSeconds":120,"Prompt":"check"}',
    })

    // Step 2: standalone stage report emitted while schedule remains open in openTools
    recorder.handleEvent({ type: 'text-delta', text: '### 阶段 1 汇报\n首批变更已下发。' })
    recorder.handleEvent({ type: 'context-usage', used: 1200, size: 100000 })

    // Wait for postUsageSettleMs to fire while schedule is still open
    await new Promise((resolve) => setTimeout(resolve, 60))

    // Standalone report MUST already be committed as a non-tool assistant/message!
    const midAssistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(midAssistantMsgs).toHaveLength(2)
    expect(
      (midAssistantMsgs[0]!.data.message as { content: Array<{ type: string }> }).content.map(
        (b) => b.type,
      ),
    ).toEqual(['text', 'tool-call'])
    expect(
      (midAssistantMsgs[1]!.data.message as { content: Array<{ type: string; text?: string }> })
        .content,
    ).toEqual([{ type: 'text', text: '### 阶段 1 汇报\n首批变更已下发。' }])

    // Schedule later completes and final report finishes normally
    recorder.handleEvent({
      type: 'tool-complete',
      callId: 'tc_sched',
      name: 'schedule',
      output: 'completed',
      isError: false,
    })
    recorder.handleEvent({ type: 'text-delta', text: '### 阶段 2 汇报\n全部完成。' })
    recorder.handleEvent({ type: 'context-usage', used: 1500, size: 100000 })
    recorder.finish(false)

    const allAssistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(allAssistantMsgs).toHaveLength(3)
    expect(
      (allAssistantMsgs[2]!.data.message as { content: Array<{ type: string; text?: string }> })
        .content,
    ).toEqual([{ type: 'text', text: '### 阶段 2 汇报\n全部完成。' }])
  })

  it('commits a usage-settled standalone reply cleanly before an arriving tool-complete closes the step', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_usage_before_tool_complete',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
      postUsageSettleMs: 500,
      postUsageIdleSettleMs: 1000,
    })

    recorder.startInitialStep()
    recorder.handleEvent({
      type: 'tool-start',
      callId: 'tc_sched_fast',
      name: 'schedule',
      arguments: '{"DurationSeconds":5}',
    })
    recorder.handleEvent({ type: 'text-delta', text: 'STAGE_1_DONE' })
    recorder.handleEvent({ type: 'context-usage', used: 19379, size: 1048576 })
    // Tool completes before 500ms timer fires
    recorder.handleEvent({
      type: 'tool-complete',
      callId: 'tc_sched_fast',
      name: 'schedule',
      output: 'completed',
      isError: false,
    })
    recorder.handleEvent({ type: 'text-delta', text: 'ALL_DONE' })
    recorder.finish(false)

    expect(events.map((e) => e.type)).toEqual([
      'step/start',
      'assistant/message',
      'tool/call',
      'assistant/message',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
    ])
    expect(
      (events[3]!.data.message as { content: Array<{ type: string; text?: string }> }).content,
    ).toEqual([{ type: 'text', text: 'STAGE_1_DONE' }])
    expect(
      (events[7]!.data.message as { content: Array<{ type: string; text?: string }> }).content,
    ).toEqual([{ type: 'text', text: 'ALL_DONE' }])
  })

  it('keeps Codex commentary-phase text attached to subsequent reasoning and tool-call without splitting', () => {
    const { session, events } = createFakeSession()
    let attemptSeq = 0
    let rev = 0

    const recorder = new ExternalStepRecorder({
      agentId: 'a_codex_commentary',
      session,
      emitter: { emitStream: () => {} },
      turn: 1,
      provider: 'codex-cli',
      model: 'gpt-6.1-sol',
      nextAttemptId: () => brandString<LlmAttemptId>(`att_${++attemptSeq}`),
      nextFrameRevision: () => ++rev,
    })

    recorder.startInitialStep()
    recorder.handleEvent({ type: 'message-start', itemId: 'msg_c1', phase: 'commentary' })
    recorder.handleEvent({ type: 'text-delta', text: '先检查告警状态。' })
    recorder.handleEvent({ type: 'reasoning-delta', text: 'checking metrics...' })
    recorder.handleEvent({
      type: 'tool-start',
      callId: 'tc_check',
      name: 'bash',
      arguments: '{"cmd":"check"}',
    })
    recorder.handleEvent({
      type: 'tool-complete',
      callId: 'tc_check',
      name: 'bash',
      output: 'healthy',
      isError: false,
    })
    recorder.handleEvent({ type: 'message-start', itemId: 'msg_f1', phase: 'final_answer' })
    recorder.handleEvent({ type: 'text-delta', text: '服务健康。' })
    recorder.finish(false)

    const assistantMsgs = events.filter((e) => e.type === 'assistant/message')
    expect(assistantMsgs).toHaveLength(2)
    expect(
      (assistantMsgs[0]!.data.message as { content: Array<{ type: string }> }).content.map(
        (b) => b.type,
      ),
    ).toEqual(['text', 'reasoning', 'tool-call'])
    expect(
      (assistantMsgs[1]!.data.message as { content: Array<{ type: string; text?: string }> })
        .content,
    ).toEqual([{ type: 'text', text: '服务健康。' }])
  })
})
