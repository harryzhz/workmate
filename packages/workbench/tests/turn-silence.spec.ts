import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  TurnSilenceTracker,
  isSilenceCliToolCallEvent,
  isWaitScheduleToolCallEvent,
} from '../src/turn-silence.js'

function toolCall(
  name: string,
  args: unknown,
  callId = 'call_1',
  turn = 1,
): SessionEvent {
  return {
    type: 'tool/call',
    data: {
      turn,
      callId,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  } as unknown as SessionEvent
}

function toolResult(
  callId: string,
  text: string,
  options: { readonly isError?: boolean; readonly turn?: number } = {},
): SessionEvent {
  return {
    type: 'tool/result',
    data: {
      turn: options.turn ?? 1,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError: options.isError ?? false,
        content: [{ type: 'text', text }],
      },
    },
  } as unknown as SessionEvent
}

describe('isSilenceCliToolCallEvent & isWaitScheduleToolCallEvent', () => {
  it('matches genuine shell workmate/lark-bridge silence commands', () => {
    expect(isSilenceCliToolCallEvent(toolCall('bash', { command: 'workmate silence' }))).toBe(true)
    expect(
      isSilenceCliToolCallEvent(
        toolCall('bash', { command: 'workmate silence --reason "无需打扰"' }),
      ),
    ).toBe(true)
    expect(
      isSilenceCliToolCallEvent(
        toolCall('run_command', { CommandLine: 'FOO=1 /usr/local/bin/workmate silence' }),
      ),
    ).toBe(true)
    expect(
      isSilenceCliToolCallEvent(
        toolCall('shell', { command: ['bash', '-lc', 'echo ok && lark-bridge silence --reason ack'] }),
      ),
    ).toBe(true)
  })

  it('rejects non-shell tools and shell commands that only mention workmate silence in literals or heredocs', () => {
    expect(
      isSilenceCliToolCallEvent(
        toolCall('apply_patch', {
          input:
            '*** Begin Patch\n*** Add File: /Users/demo/followup-prompt.md\n+无新增可行动证据时 workmate silence。\n*** End Patch',
        }),
      ),
    ).toBe(false)

    expect(
      isSilenceCliToolCallEvent(
        toolCall('write_file', {
          Path: '/Users/demo/notes.md',
          Content: '已闭环时调用 workmate silence',
        }),
      ),
    ).toBe(false)

    expect(
      isSilenceCliToolCallEvent(
        toolCall('bash', {
          command:
            "workmate reminder create --title '核查' --after 600 --prompt '已闭环时调用 workmate silence 静默'",
        }),
      ),
    ).toBe(false)

    expect(
      isSilenceCliToolCallEvent(
        toolCall('bash', {
          command: "cat <<'EOF' > /Users/demo/prompt.md\n无变化时执行 workmate silence\nEOF",
        }),
      ),
    ).toBe(false)

    expect(
      isSilenceCliToolCallEvent(
        toolCall('bash', { command: 'grep -n "workmate silence" src/turn-runner.ts' }),
      ),
    ).toBe(false)

    expect(
      isSilenceCliToolCallEvent(
        toolCall('bash', { command: '# workmate silence\necho workmate silence' }),
      ),
    ).toBe(false)
  })

  it('identifies built-in schedule wait timers without matching workmate schedule CLI bash calls', () => {
    expect(
      isWaitScheduleToolCallEvent(
        toolCall('schedule', { DurationSeconds: 120, Prompt: 'Check build status' }),
      ),
    ).toBe(true)
    expect(
      isWaitScheduleToolCallEvent(toolCall('bash', { command: 'workmate schedule list' })),
    ).toBe(false)
  })
})

describe('TurnSilenceTracker', () => {
  it('extracts silence reason from tool/result and rejects failed or denied silence calls', () => {
    const okTracker = new TurnSilenceTracker()
    const obsCall = okTracker.observeToolCall(
      toolCall('bash', { command: 'workmate silence --reason "草稿理由"' }, 'c_ok'),
    )
    expect(obsCall.matchedSilenceCli).toBe(true)
    expect(okTracker.silencedByTool).toBe(true)

    const obsRes = okTracker.observeToolResult(
      toolResult(
        'c_ok',
        JSON.stringify({
          output:
            'Command exited with code 0.\n\nCommand output:\n{"ok":true,"silenced":true,"reason":"最终静默原因"}',
          exit_code: 0,
        }),
      ),
    )
    expect(obsRes.silenceConfirmed).toBe(true)
    expect(okTracker.silencedByTool).toBe(true)
    expect(okTracker.silenceReason).toBe('最终静默原因')

    const deniedTracker = new TurnSilenceTracker()
    deniedTracker.observeToolCall(toolCall('bash', { command: 'workmate silence' }, 'c_deny'))
    const denyRes = deniedTracker.observeToolResult(
      toolResult(
        'c_deny',
        JSON.stringify({
          output: 'Command output:\n{"ok":true,"silenced":false,"message":"当前轮次不允许静默"}',
          exit_code: 0,
        }),
      ),
    )
    expect(denyRes.silenceRejected).toBe(true)
    expect(deniedTracker.silencedByTool).toBe(false)
  })

  it('invalidates stale silence set before a built-in schedule wakeup while honoring silence called afterwards', () => {
    const tracker = new TurnSilenceTracker()

    tracker.observeToolCall(
      toolCall('schedule', { DurationSeconds: 120, Prompt: 'Check eval' }, 'c_sched_1'),
    )
    tracker.observeToolCall(
      toolCall('bash', { command: 'workmate silence --reason "waiting timer"' }, 'c_sil_1'),
    )
    tracker.observeToolResult(
      toolResult(
        'c_sil_1',
        JSON.stringify({ output: '{"ok":true,"silenced":true,"reason":"waiting timer"}', exit_code: 0 }),
      ),
    )
    expect(tracker.silencedByTool).toBe(true)

    // Built-in schedule timer fires and resumes the same turn -> stale silence cleared
    const wakeup = tracker.observeToolResult(toolResult('c_sched_1', 'completed'))
    expect(wakeup.scheduleWokeUp).toBe(true)
    expect(tracker.silencedByTool).toBe(false)
    expect(tracker.silenceReason).toBeUndefined()

    // If the agent genuinely decides to silence AFTER waking up, it is respected
    tracker.observeToolCall(
      toolCall('bash', { command: 'workmate silence --reason "复查后无需打扰"' }, 'c_sil_2'),
    )
    tracker.observeToolResult(
      toolResult(
        'c_sil_2',
        JSON.stringify({ output: '{"ok":true,"silenced":true,"reason":"复查后无需打扰"}', exit_code: 0 }),
      ),
    )
    expect(tracker.silencedByTool).toBe(true)
    expect(tracker.silenceReason).toBe('复查后无需打扰')
  })
})
