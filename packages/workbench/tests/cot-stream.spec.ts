import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  COT_MAX_TEXT_CHARS,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  type CotEventPayload,
  type CreateCotMessageOptions,
  type InboundLarkMessage,
  type LarkBotTransport,
  type SendLarkReplyInput,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkBridgeManager } from '../src/bridge-manager.js'
import {
  TurnCotController,
  closeOrphanCotBubble,
  type CotTransportLike,
  type TurnCotInputEvent,
} from '../src/cot-stream-controller.js'
import { handleSlashCommand } from '../src/slash-commands.js'
import { LarkBridgeStore } from '../src/store.js'
import { reattachTurnAndCollectReply, runTurnAndCollectReply } from '../src/turn-runner.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-lark-cot-'): string {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createMockCotTransport(overrides: Partial<CotTransportLike> = {}) {
  const created: CreateCotMessageOptions[] = []
  const appended: Array<{ cotId: string; messageId: string; events: readonly CotEventPayload[] }> =
    []
  const completed: Array<{ cotId: string; messageId: string; reason: 'done' | 'error' }> = []

  const transport: CotTransportLike = {
    createCotMessage:
      overrides.createCotMessage ??
      vi.fn(async (opts: CreateCotMessageOptions) => {
        created.push(opts)
        return { cotId: `cot_${created.length}`, messageId: `om_cot_${created.length}` }
      }),
    appendCotEvents:
      overrides.appendCotEvents ??
      vi.fn(async (cotId: string, messageId: string, events: readonly CotEventPayload[]) => {
        appended.push({ cotId, messageId, events })
        return { alreadyTerminal: false }
      }),
    completeCotMessage:
      overrides.completeCotMessage ??
      vi.fn(async (cotId: string, messageId: string, reason: 'done' | 'error') => {
        completed.push({ cotId, messageId, reason })
        return { alreadyTerminal: false }
      }),
  }

  const allEventTypes = () => appended.flatMap((b) => b.events.map((e) => e.event_type))

  return { transport, created, appended, completed, allEventTypes }
}

describe('TurnCotController & closeOrphanCotBubble', () => {
  it('stays lazy and creates no Feishu CoT bubble when a turn emits no reasoning or tool calls', async () => {
    const mock = createMockCotTransport()
    const onSettled = vi.fn()
    const controller = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'reply',
      messageId: 'om_msg_1',
      threadKey: 'sess-1',
      runId: 'run-1',
      toolResultEnabled: true,
      onSettled,
    })

    await controller.finish('done')
    expect(mock.created).toHaveLength(0)
    expect(mock.appended).toHaveLength(0)
    expect(mock.completed).toHaveLength(0)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('streams reasoning deltas, deduplicates committed reasoning of the same step, and emits tool calls & results', async () => {
    const mock = createMockCotTransport()
    const onCreated = vi.fn()
    const controller = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'new-topic',
      messageId: 'om_msg_1',
      threadKey: 'sess-1',
      runId: 'run-stream',
      toolResultEnabled: true,
      flushIntervalMs: 25,
      onCreated,
    })

    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b1',
      stepKey: '1:1',
      text: '先读取配置文件',
    })
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b1',
      stepKey: '1:1',
      text: '确认端口设置',
    })
    controller.push({ type: 'reasoning-block-end', blockKey: 'b1' })
    // Committed reasoning for the same step must be skipped to prevent duplicate paragraphs
    controller.push({
      type: 'reasoning-message',
      stepKey: '1:1',
      text: '先读取配置文件确认端口设置',
    })
    controller.push({
      type: 'tool-call',
      callId: 'tc_1',
      name: 'read_file',
      arguments: JSON.stringify({ path: 'src/config.ts' }),
    })
    controller.push({
      type: 'tool-result',
      callId: 'tc_1',
      output: 'export const PORT = 3890',
      isError: false,
    })

    await controller.finish('done')

    expect(onCreated).toHaveBeenCalledWith({ cotId: 'cot_1', messageId: 'om_cot_1' })
    expect(mock.created).toEqual([
      { chatId: 'oc_chat_1', originMessageId: 'om_msg_1', replyInThread: true },
    ])
    const types = mock.allEventTypes()
    expect(types[0]).toBe('RUN_STARTED')
    expect(types[1]).toBe('REASONING_START')
    expect(types.filter((t) => t === 'REASONING_MESSAGE_START')).toHaveLength(1)
    expect(types).toContain('TOOL_CALL_START')
    expect(types).toContain('TOOL_CALL_RESULT')
    expect(types.slice(-2)).toEqual(['REASONING_END', 'RUN_FINISHED'])
    // Normal completion closes via RUN_FINISHED without needing explicit complete endpoint
    expect(mock.completed).toHaveLength(0)
  })

  it('inserts a placeholder reasoning node when a turn starts directly with a tool call and respects toolResultEnabled=false', async () => {
    const mock = createMockCotTransport()
    const controller = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'p2p',
      replyMode: 'reply',
      messageId: 'om_msg_2',
      threadKey: 'sess-2',
      runId: 'run-direct-tool',
      toolResultEnabled: false,
    })

    controller.push({
      type: 'tool-call',
      callId: 'tc_direct',
      name: 'bash',
      arguments: JSON.stringify({ command: 'ls -la' }),
    })
    controller.push({
      type: 'tool-result',
      callId: 'tc_direct',
      output: 'README.md',
      isError: false,
    })

    await controller.finish('done')

    const types = mock.allEventTypes()
    const placeholderStartIdx = types.indexOf('REASONING_MESSAGE_START')
    const toolStartIdx = types.indexOf('TOOL_CALL_START')
    expect(placeholderStartIdx).toBeGreaterThan(-1)
    expect(toolStartIdx).toBeGreaterThan(placeholderStartIdx)
    const resultEvent = mock.appended
      .flatMap((b) => b.events)
      .find((e) => e.event_type === 'TOOL_CALL_RESULT')
    expect(resultEvent).toBeDefined()
    const outer = JSON.parse(resultEvent!.content) as { content: string }
    expect(JSON.parse(outer.content)).toEqual({ type: 'text', text: '已完成' })
  })

  it('isolates append failures and explicitly closes created bubbles on finish/interruption', async () => {
    let appendCount = 0
    const mock = createMockCotTransport({
      appendCotEvents: vi.fn(async () => {
        appendCount += 1
        if (appendCount === 1) throw new Error('network_blip')
        return { alreadyTerminal: false }
      }),
    })
    const logs: string[] = []
    const controller = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'p2p',
      replyMode: 'reply',
      messageId: 'om_msg_3',
      threadKey: 'sess-3',
      runId: 'run-fault',
      toolResultEnabled: true,
      log: (_lvl, msg) => logs.push(msg),
    })

    controller.push({ type: 'reasoning-message', text: '正在排查日志' })
    await sleep(20)
    await controller.finish('interrupted', { notice: '执行中断' })

    expect(controller.isDisabled).toBe(true)
    expect(controller.isSettled).toBe(true)
    expect(mock.completed).toEqual([
      { cotId: 'cot_1', messageId: 'om_cot_1', reason: 'error' },
    ])
    expect(logs.length).toBeGreaterThan(0)
  })

  it('annotates before completing in closeOrphanCotBubble when reason is error', async () => {
    const mock = createMockCotTransport()
    await closeOrphanCotBubble(mock.transport, {
      cotId: 'cot_orphan',
      messageId: 'om_cot_orphan',
      reason: 'error',
      notice: '服务重启中断',
    })

    expect(mock.appended).toHaveLength(1)
    expect(mock.allEventTypes()).toEqual([
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
    ])
    expect(mock.completed).toEqual([
      { cotId: 'cot_orphan', messageId: 'om_cot_orphan', reason: 'error' },
    ])
  })

  it('pauses cleanly for hot-reload handoff and resumes appending into the exact same CoT bubble without erroring', async () => {
    const mock = createMockCotTransport()
    const onSettledV1 = vi.fn()
    const c1 = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'reply',
      messageId: 'om_msg_handoff',
      threadKey: 'sess-handoff',
      runId: 'run-handoff',
      toolResultEnabled: true,
      onSettled: onSettledV1,
    })

    c1.push({ type: 'reasoning-message', text: '热更新前正在执行压测' })
    await sleep(20)
    expect(c1.entity).toEqual({ cotId: 'cot_1', messageId: 'om_cot_1' })

    await c1.pauseForHandoff({ notice: '服务热更新重载，正在后台继续执行…' })
    expect(mock.completed).toHaveLength(0)
    expect(onSettledV1).not.toHaveBeenCalled()
    expect(mock.allEventTypes()).not.toContain('REASONING_END')
    expect(mock.allEventTypes()).not.toContain('RUN_FINISHED')

    // Reloaded controller adopts the same cotId/messageId and completes as done
    const onSettledV2 = vi.fn()
    const c2 = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'reply',
      messageId: 'om_msg_handoff',
      threadKey: 'sess-handoff',
      runId: 'run-handoff',
      toolResultEnabled: true,
      existingCot: c1.entity,
      onSettled: onSettledV2,
    })

    c2.push({
      type: 'tool-call',
      callId: 'tc_post_reload',
      name: 'bash',
      arguments: JSON.stringify({ command: 'echo done' }),
    })
    c2.push({
      type: 'tool-result',
      callId: 'tc_post_reload',
      output: 'done',
      isError: false,
    })
    await c2.finish('done')

    expect(mock.created).toHaveLength(1)
    expect(mock.completed).toHaveLength(0)
    expect(onSettledV2).toHaveBeenCalledTimes(1)
    const types = mock.allEventTypes()
    expect(types.filter((t) => t === 'RUN_STARTED')).toHaveLength(1)
    expect(types).toContain('TOOL_CALL_START')
    expect(types.slice(-2)).toEqual(['REASONING_END', 'RUN_FINISHED'])
  })

  it('annotates before completing in closeOrphanCotBubble when reason is done with notice', async () => {
    const mock = createMockCotTransport()
    await closeOrphanCotBubble(mock.transport, {
      cotId: 'cot_graceful',
      messageId: 'om_cot_graceful',
      reason: 'done',
      notice: '服务重启后正在自动恢复执行',
    })

    expect(mock.appended).toHaveLength(1)
    expect(mock.allEventTypes()).toEqual([
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
    ])
    expect(mock.completed).toEqual([
      { cotId: 'cot_graceful', messageId: 'om_cot_graceful', reason: 'done' },
    ])
  })

  it('skips creating a CoT bubble when finished silently before creation, and closes cleanly as done if creation was already in flight', async () => {
    // 1. Finished silently with no events / before creation -> zero API calls
    const idleMock = createMockCotTransport()
    const idleController = new TurnCotController({
      transport: idleMock.transport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'reply',
      messageId: 'om_msg_silent_idle',
      threadKey: 'sess-silent-idle',
      runId: 'run-silent-idle',
      toolResultEnabled: true,
    })
    await idleController.finish('silent', { notice: '已核查，无需回复' })
    expect(idleMock.created).toHaveLength(0)
    expect(idleMock.appended).toHaveLength(0)
    expect(idleMock.completed).toHaveLength(0)
    expect(idleController.isSettled).toBe(true)

    // 2. Finish('silent') arrives while createCotMessage is already in flight -> closes as done (never error)
    let resolveCreate!: (res: { cotId: string; messageId: string }) => void
    const appended: Array<{ cotId: string; messageId: string; events: readonly CotEventPayload[] }> = []
    const completed: Array<{ cotId: string; messageId: string; reason: 'done' | 'error' }> = []
    const raceTransport: CotTransportLike = {
      createCotMessage: vi.fn(
        () =>
          new Promise<{ cotId: string; messageId: string }>((resolve) => {
            resolveCreate = resolve
          }),
      ),
      appendCotEvents: vi.fn(async (cotId, messageId, events) => {
        appended.push({ cotId, messageId, events })
        return { alreadyTerminal: false }
      }),
      completeCotMessage: vi.fn(async (cotId, messageId, reason) => {
        completed.push({ cotId, messageId, reason })
        return { alreadyTerminal: false }
      }),
    }
    const raceController = new TurnCotController({
      transport: raceTransport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'reply',
      messageId: 'om_msg_silent_race',
      threadKey: 'sess-silent-race',
      runId: 'run-silent-race',
      toolResultEnabled: true,
    })

    raceController.push({ type: 'reasoning-message', text: '正在核对发布状态' })
    const finishPromise = raceController.finish('silent', { notice: '已核查，无需回复（中间阶段无异常）' })
    resolveCreate({ cotId: 'cot_race_1', messageId: 'om_cot_race_1' })
    await finishPromise

    expect(completed).toHaveLength(0)
    const allEvents = appended.flatMap((b) => b.events)
    const finishEvent = allEvents.find((e) => e.event_type === 'RUN_FINISHED')
    expect(finishEvent).toBeDefined()
    expect(JSON.parse(finishEvent!.content)).toMatchObject({ status: 'done' })
    const noticeEvent = allEvents.find(
      (e) =>
        e.event_type === 'REASONING_MESSAGE_CONTENT' &&
        e.content.includes('已核查，无需回复（中间阶段无异常）'),
    )
    expect(noticeEvent).toBeDefined()
    expect(raceController.isSettled).toBe(true)
  })

  it('redacts split streaming reasoning deltas while preserving spacing and redacting tool/notice events', async () => {
    const mock = createMockCotTransport()
    const controller = new TurnCotController({
      transport: mock.transport,
      chatId: 'oc_chat_1',
      chatType: 'group',
      replyMode: 'reply',
      messageId: 'om_msg_redact',
      threadKey: 'sess-redact',
      runId: 'run-redact',
      toolResultEnabled: true,
      flushIntervalMs: 20,
    })

    // Stream deltas split mid-token across flushes, plus inter-word spaces that must not collapse
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: 'Hello ',
    })
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: 'world, auth Bear',
    })
    await sleep(30)
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: 'er secret_stream_123 | key sk-12345',
    })
    await sleep(30)
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: '67890abcd | url?tok',
    })
    await sleep(30)
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: 'en=tok_stream_456&ok=1 | mail alice.w',
    })
    await sleep(30)
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: 'ang@example.com | tel 138001',
    })
    await sleep(30)
    controller.push({
      type: 'reasoning-delta',
      blockKey: 'b-redact',
      stepKey: '1:1',
      text: '38000',
    })
    controller.push({ type: 'reasoning-block-end', blockKey: 'b-redact' })

    controller.push({
      type: 'tool-call',
      callId: 'tc_redact_1',
      name: 'bash',
      arguments: JSON.stringify({
        command: 'curl -H "Authorization: Bearer secret_tool_789" https://api.example.com?token=tok_tool_000',
        api_key: 'key_tool_111',
      }),
    })
    controller.push({
      type: 'tool-result',
      callId: 'tc_redact_1',
      output: 'owner=user@example.com phone=13900139000 token="tok_result_222"',
      isError: false,
    })

    await controller.finish('interrupted', {
      notice: '中断于 Bearer secret_notice_333',
    })

    const allEvents = mock.appended.flatMap((b) => b.events)
    const serializedAll = JSON.stringify(allEvents)
    for (const leaked of [
      'secret_stream_123',
      '1234567890abcd',
      'tok_stream_456',
      'alice.wang@example.com',
      '13800138000',
      'secret_tool_789',
      'tok_tool_000',
      'key_tool_111',
      'user@example.com',
      '13900139000',
      'tok_result_222',
      'secret_notice_333',
    ]) {
      expect(serializedAll).not.toContain(leaked)
    }

    const reasoningDeltas = allEvents
      .filter((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')
      .map((e) => JSON.parse(e.content) as { messageId: string; delta: string })
    const streamMessageId = reasoningDeltas[0]!.messageId
    const streamedReasoning = reasoningDeltas
      .filter((d) => d.messageId === streamMessageId)
      .map((d) => d.delta)
      .join('')
    expect(streamedReasoning).toBe(
      'Hello world, auth Bearer [REDACTED] | key sk-[REDACTED] | url?[REDACTED_SECRET]&ok=1 | mail [已脱敏邮箱] | tel [已脱敏号码]',
    )

    const toolStart = allEvents.find((e) => e.event_type === 'TOOL_CALL_START')
    expect(toolStart).toBeDefined()
    expect((JSON.parse(toolStart!.content) as { title: string }).title).toContain(
      '执行命令 · curl -H "Authorization: Bearer [REDACTED]"',
    )

    const toolResult = allEvents.find((e) => e.event_type === 'TOOL_CALL_RESULT')
    expect(toolResult).toBeDefined()
    const toolResultOuter = JSON.parse(toolResult!.content) as { content: string }
    expect((JSON.parse(toolResultOuter.content) as { code: string }).code).toBe(
      'owner=[已脱敏邮箱] phone=[已脱敏号码] token="[REDACTED_SECRET]"',
    )
  })

  it('redacts secrets and PII straddling the COT_MAX_TEXT_CHARS streaming cap before truncating and closes cleanly at zero budget', async () => {
    const scenarios = [
      {
        label: 'phone',
        secretParts: ['138001', '38000 tail'],
        leakedPrefix: '138001',
      },
      {
        label: 'sk-key',
        secretParts: ['sk-12345', '67890abcdef tail'],
        leakedPrefix: '12345',
      },
      {
        label: 'email',
        secretParts: ['alice.wang@exa', 'mple.com tail'],
        leakedPrefix: 'alice.wang',
      },
      {
        label: 'close-flush-sk',
        secretParts: ['sk-12345', '67890abcdef'],
        leakedPrefix: '12345',
      },
    ]

    for (const scenario of scenarios) {
      const mock = createMockCotTransport()
      const controller = new TurnCotController({
        transport: mock.transport,
        chatId: 'oc_chat_1',
        chatType: 'group',
        replyMode: 'reply',
        messageId: `om_msg_cap_${scenario.label}`,
        threadKey: `sess-cap-${scenario.label}`,
        runId: `run-cap-${scenario.label}`,
        toolResultEnabled: true,
        flushIntervalMs: 20,
      })

      // Fill right up to COT_MAX_TEXT_CHARS - 6 so the secret straddles the 16,000-char cap
      const filler = `${'中'.repeat(COT_MAX_TEXT_CHARS - 6)}`
      controller.push({
        type: 'reasoning-delta',
        blockKey: 'b-cap',
        stepKey: '1:1',
        text: filler,
      })
      for (const part of scenario.secretParts) {
        controller.push({
          type: 'reasoning-delta',
          blockKey: 'b-cap',
          stepKey: '1:1',
          text: part,
        })
        await sleep(30)
      }
      // Extra deltas beyond the cap must be ignored without leaking or emitting empty content
      controller.push({
        type: 'reasoning-delta',
        blockKey: 'b-cap',
        stepKey: '1:1',
        text: 'extra Bearer secret_over_cap_999',
      })
      controller.push({ type: 'reasoning-block-end', blockKey: 'b-cap' })
      await controller.finish('done')

      const allEvents = mock.appended.flatMap((b) => b.events)
      const contentEvents = allEvents.filter((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')
      const fullStream = contentEvents
        .map((e) => (JSON.parse(e.content) as { delta: string }).delta)
        .join('')

      expect(fullStream.length).toBeLessThanOrEqual(COT_MAX_TEXT_CHARS)
      expect(fullStream).not.toContain(scenario.leakedPrefix)
      expect(fullStream).not.toContain('secret_over_cap_999')
      expect(contentEvents.every((e) => (JSON.parse(e.content) as { delta: string }).delta.length > 0)).toBe(
        true,
      )
      expect(allEvents.filter((e) => e.event_type === 'REASONING_MESSAGE_END')).toHaveLength(1)
    }
  })
})

describe('/cot slash command, SQLite v12 migration, and turn-runner event forwarding', () => {
  it('handles /cot in P2P and enforces admin permission in groups', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    try {
      const bot = store.upsertBot({
        id: 'cot-bot',
        name: 'CoT-Bot',
        larkAppId: 'cli_cot_cmd',
        larkAppSecret: 'sec_demo',
        defaultWorkingDir: dir,
        adminUsers: ['ou_admin_1'],
      })

      const replies: string[] = []
      const deps = {
        ctx: {} as Context,
        store,
        runtimes: {} as never,
        unbindRoute: vi.fn(async () => false),
        sessionWebUrl: (sid: string) => `http://example.local/${sid}`,
        runTurn: vi.fn(async () => ''),
      }

      // P2P: turn on bot default
      await handleSlashCommand(deps, {
        bot,
        chatType: 'p2p',
        chatId: 'oc_p2p_1',
        senderOpenId: 'ou_member_1',
        senderType: 'user',
        command: { name: 'cot', args: 'on' },
        routeKey: 'cli_cot_cmd:oc_p2p_1',
        workingDir: dir,
        workspaceName: 'demo',
        reply: async (t) => {
          replies.push(t)
        },
      })
      expect(store.getBot('cot-bot')?.cotEnabled).toBe(true)
      expect(replies.at(-1)).toContain('已开启')
      expect(replies.at(-1)).not.toContain('长任务进度提示')

      // Group: non-admin cannot toggle
      const nonAdminReplies: string[] = []
      await handleSlashCommand(deps, {
        bot: store.getBot('cot-bot')!,
        chatType: 'group',
        chatId: 'oc_group_1',
        senderOpenId: 'ou_member_2',
        senderType: 'user',
        command: { name: 'cot', args: 'off' },
        routeKey: 'cli_cot_cmd:oc_group_1',
        workingDir: dir,
        workspaceName: 'demo',
        reply: async (t) => {
          nonAdminReplies.push(t)
        },
      })
      expect(nonAdminReplies[0]).toContain('管理员')
      expect(store.getGroup('cot-bot', 'oc_group_1')).toBeUndefined()

      // Group: bot sender cannot toggle even with admin openId
      await handleSlashCommand(deps, {
        bot: store.getBot('cot-bot')!,
        chatType: 'group',
        chatId: 'oc_group_1',
        senderOpenId: 'ou_admin_1',
        senderType: 'bot',
        command: { name: 'cot', args: 'off' },
        routeKey: 'cli_cot_cmd:oc_group_1',
        workingDir: dir,
        workspaceName: 'demo',
        reply: async (t) => {
          nonAdminReplies.push(t)
        },
      })
      expect(nonAdminReplies.at(-1)).toContain('仅人类管理员')
      expect(store.getGroup('cot-bot', 'oc_group_1')).toBeUndefined()

      // Group: admin can override to off and back to inherit
      const adminReplies: string[] = []
      await handleSlashCommand(deps, {
        bot: store.getBot('cot-bot')!,
        chatType: 'group',
        chatId: 'oc_group_1',
        senderOpenId: 'ou_admin_1',
        senderType: 'user',
        command: { name: 'cot', args: 'off' },
        routeKey: 'cli_cot_cmd:oc_group_1',
        workingDir: dir,
        workspaceName: 'demo',
        reply: async (t) => {
          adminReplies.push(t)
        },
      })
      expect(store.getGroup('cot-bot', 'oc_group_1')?.cotEnabled).toBe('off')
      expect(adminReplies.at(-1)).toContain('关闭')

      await handleSlashCommand(deps, {
        bot: store.getBot('cot-bot')!,
        group: store.getGroup('cot-bot', 'oc_group_1'),
        chatType: 'group',
        chatId: 'oc_group_1',
        senderOpenId: 'ou_admin_1',
        senderType: 'user',
        command: { name: 'cot', args: 'inherit' },
        routeKey: 'cli_cot_cmd:oc_group_1',
        workingDir: dir,
        workspaceName: 'demo',
        reply: async (t) => {
          adminReplies.push(t)
        },
      })
      expect(store.getGroup('cot-bot', 'oc_group_1')?.cotEnabled).toBe('inherit')
      expect(adminReplies.at(-1)).toContain('跟随数字伙伴默认')
    } finally {
      store.close()
    }
  })

  it('persists and hydrates cotId and cotMessageId in pending_turns (SQLite migration v12)', () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    try {
      store.upsertPendingTurn({
        id: 'pt-cot-1',
        botId: 'cot-bot',
        chatId: 'oc_chat_1',
        messageId: 'om_msg_1',
        routeKey: 'cli_cot:oc_chat_1',
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        startedAtMs: 1_000,
        cotId: 'cot_persisted_1',
        cotMessageId: 'om_cot_persisted_1',
      })

      const loaded = store.listPendingTurns()
      expect(loaded).toHaveLength(1)
      expect(loaded[0]!.cotId).toBe('cot_persisted_1')
      expect(loaded[0]!.cotMessageId).toBe('om_cot_persisted_1')
    } finally {
      store.close()
    }
  })

  it('forwards live agent/assistant-stream reasoning deltas and session/event tool events to onCotEvent', async () => {
    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const session = { id: 'sess-cot-runner' } as unknown as Session
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let set = eventListeners.get(name)
        if (!set) {
          set = new Set()
          eventListeners.set(name, set)
        }
        set.add(fn)
        return () => {
          set!.delete(fn)
        }
      },
    } as unknown as Context

    const emitEvent = (name: string, ...args: unknown[]) => {
      for (const fn of eventListeners.get(name) ?? []) fn(...args)
    }

    const received: TurnCotInputEvent[] = []
    const agent = {
      session,
      followup(userMsg: { id?: string }) {
        emitEvent('session/event', session, { type: 'turn/start', data: { turn: 1 } })
        emitEvent('session/event', session, {
          type: 'user/message',
          data: { id: userMsg.id, turn: 1 },
        })
        emitEvent('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'start', attemptId: 'att-1', turn: 1, step: 1 },
        })
        emitEvent('agent/assistant-stream', {
          agent: { session },
          frame: {
            type: 'chunk',
            attemptId: 'att-1',
            chunk: { type: 'reasoning-delta', index: 0, text: '流式思考中...' },
          },
        })
        emitEvent('agent/assistant-stream', {
          agent: { session },
          frame: {
            type: 'chunk',
            attemptId: 'att-1',
            chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '流式思考中...' } },
          },
        })
        emitEvent('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'end', attemptId: 'att-1' },
        })
        emitEvent('session/event', session, {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: {
              content: [
                { type: 'reasoning', text: '流式思考中...' },
                { type: 'text', text: '先检查代码目录。' },
                { type: 'tool-call', id: 'tc-1', name: 'read_file', arguments: '{"path":"a.ts"}' },
              ],
            },
          },
        })
        emitEvent('session/event', session, {
          type: 'tool/call',
          data: {
            turn: 1,
            step: 1,
            callId: 'tc-1',
            name: 'read_file',
            arguments: '{"path":"a.ts"}',
          },
        })
        emitEvent('session/event', session, {
          type: 'tool/result',
          data: {
            turn: 1,
            step: 1,
            message: {
              toolCallId: 'tc-1',
              isError: false,
              content: [{ type: 'text', text: 'export const x = 1' }],
            },
          },
        })
        emitEvent('session/event', session, {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 2,
            message: {
              content: [{ type: 'text', text: '最终答复：一切正常。' }],
            },
          },
        })
        emitEvent('session/event', session, {
          type: 'turn/end',
          data: { turn: 1, reason: { type: 'done' } },
        })
      },
    } as unknown as Agent

    const reply = await runTurnAndCollectReply(ctx, agent, '帮我查一下', {
      onCotEvent: (ev) => received.push(ev),
    })

    expect(reply).toBe('最终答复：一切正常。')
    expect(received.some((e) => e.type === 'reasoning-delta' && e.text === '流式思考中...')).toBe(
      true,
    )
    expect(received.some((e) => e.type === 'reasoning-block-end')).toBe(true)
    expect(received.some((e) => e.type === 'commentary-text' && e.text === '先检查代码目录。')).toBe(
      true,
    )
    expect(received.some((e) => e.type === 'tool-call' && e.callId === 'tc-1')).toBe(true)
    expect(
      received.some(
        (e) => e.type === 'tool-result' && e.callId === 'tc-1' && e.output === 'export const x = 1',
      ),
    ).toBe(true)
  })

  it('mirrors mid-turn standalone wait text into onCotEvent without duplicating the terminal reply when onStandaloneReply is omitted', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const emitEvent = (name: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let set = listeners.get(name)
        if (!set) {
          set = new Set()
          listeners.set(name, set)
        }
        set.add(fn)
        return () => set.delete(fn)
      },
    } as unknown as Context

    const session = { id: 'sess-cot-standalone' } as unknown as Session
    const received: TurnCotInputEvent[] = []
    const agent = {
      session,
      followup() {
        emitEvent('session/event', session, { type: 'turn/start', data: { turn: 1 } })
        emitEvent('session/event', session, {
          type: 'tool/call',
          data: { turn: 1, step: 1, callId: 'bg-1', name: 'bash', arguments: '{"command":"pnpm test"}' },
        })
        // Standalone wait text emitted while background tool is still open
        emitEvent('session/event', session, {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { content: [{ type: 'text', text: 'Waiting for tests to finish.' }] },
          },
        })
        emitEvent('session/event', session, {
          type: 'tool/result',
          data: {
            turn: 1,
            step: 1,
            message: { toolCallId: 'bg-1', content: [{ type: 'text', text: 'all passed' }] },
          },
        })
        // Terminal standalone reply
        emitEvent('session/event', session, {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 2,
            message: { content: [{ type: 'text', text: '最终结果：所有测试均通过。' }] },
          },
        })
        emitEvent('session/event', session, {
          type: 'turn/end',
          data: { turn: 1, reason: { kind: 'completed' } },
        })
      },
    } as unknown as Agent

    const reply = await runTurnAndCollectReply(ctx, agent, [{ type: 'text', text: '跑测试' }], {
      onCotEvent: (ev) => received.push(ev),
    })

    expect(reply).toBe('最终结果：所有测试均通过。')
    expect(
      received.filter((e) => e.type === 'commentary-text').map((e) => e.text),
    ).toEqual(['Waiting for tests to finish.'])
  })

  it('suppresses pre-reload snapshot standalone text from CoT while mirroring post-reattach live standalone wait text', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const emitEvent = (name: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    }
    const ctx = {
      on(name: string, fn: (...args: unknown[]) => void) {
        let set = listeners.get(name)
        if (!set) {
          set = new Set()
          listeners.set(name, set)
        }
        set.add(fn)
        return () => set.delete(fn)
      },
    } as unknown as Context

    const snapshot: SessionEvent[] = [
      { type: 'turn/start', seq: 1, data: { turn: 1 } } as unknown as SessionEvent,
      {
        type: 'user/message',
        seq: 2,
        data: { id: 'u-reattach-1', content: [{ type: 'text', text: 'om_reattach_cot' }] },
      } as unknown as SessionEvent,
      {
        type: 'tool/call',
        seq: 3,
        data: { turn: 1, step: 1, callId: 'bg-pre', name: 'bash', arguments: '{}' },
      } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        seq: 4,
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: 'Waiting before reload (must not duplicate).' }] },
        },
      } as unknown as SessionEvent,
    ]
    const session = {
      id: 'sess-cot-reattach-standalone',
      snapshotEvents: () => snapshot,
    } as unknown as Session
    const agent = { session, status: 'running' } as unknown as Agent

    const received: TurnCotInputEvent[] = []
    const promise = reattachTurnAndCollectReply(ctx, agent, {
      targetTurn: 1,
      expectedUserMessageId: 'u-reattach-1',
      onCotEvent: (ev) => received.push(ev),
    })

    // Live events arriving AFTER reattach
    emitEvent('session/event', session, {
      type: 'assistant/message',
      seq: 5,
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: 'Waiting after reload (live CoT).' }] },
      },
    })
    emitEvent('session/event', session, {
      type: 'tool/result',
      seq: 6,
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: 'bg-pre', content: [{ type: 'text', text: 'ok' }] },
      },
    })
    emitEvent('session/event', session, {
      type: 'assistant/message',
      seq: 7,
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: 'text', text: '热更后最终结果。' }] },
      },
    })
    emitEvent('session/event', session, {
      type: 'turn/end',
      seq: 8,
      data: { turn: 1, reason: { kind: 'completed' } },
    })

    const res = await promise
    expect(res.outcome).toBe('completed')
    expect(res.replyText).toBe('热更后最终结果。')
    expect(
      received.filter((e) => e.type === 'commentary-text').map((e) => e.text),
    ).toEqual(['Waiting after reload (live CoT).'])
  })
})

describe('InboundPipeline native CoT end-to-end lifecycle & orphan recovery', () => {
  function createPipelineHarness(
    cotEnabled: boolean,
    options: { readonly finalReplyText?: string } = {},
  ) {
    const finalReplyText = options.finalReplyText ?? '全部测试已通过。'
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const agents = new Map<string, { session: Session; followup: (msg: unknown) => void }>()
    let turnSeq = 0

    const emitEvent = (name: string, ...args: unknown[]) => {
      for (const fn of [...(eventListeners.get(name) ?? [])]) fn(...args)
    }

    const ctx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            archivedSessionIds: [] as string[],
            create: async (_cwd: string, title?: string) => ({
              id: 'ws-cot',
              title: title ?? 'demo',
              cwd: dir,
              sessionIds: [] as string[],
              setTitle: vi.fn(),
              attachSession: vi.fn(),
            }),
            archiveSession: vi.fn().mockReturnValue(true),
          }
        }
        return undefined
      },
      inject: vi.fn(),
      effect: () => () => {},
      on: (name: string, fn: (...args: unknown[]) => void) => {
        let set = eventListeners.get(name)
        if (!set) {
          set = new Set()
          eventListeners.set(name, set)
        }
        set.add(fn)
        return () => {
          set!.delete(fn)
        }
      },
      sessions: { get: (id: string) => agents.get(id)?.session },
      agents: {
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
              queueMicrotask(() => {
                emitEvent('session/event', session, { type: 'turn/start', data: { turn } })
                emitEvent('session/event', session, {
                  type: 'user/message',
                  data: { id: userMsg.id, turn },
                })
                emitEvent('agent/assistant-stream', {
                  agent: { session },
                  frame: { type: 'start', attemptId: 'att-e2e-1', turn, step: 1 },
                })
                emitEvent('agent/assistant-stream', {
                  agent: { session },
                  frame: {
                    type: 'chunk',
                    attemptId: 'att-e2e-1',
                    chunk: { type: 'reasoning-delta', index: 0, text: '分析日志中...' },
                  },
                })
                emitEvent('agent/assistant-stream', {
                  agent: { session },
                  frame: {
                    type: 'chunk',
                    attemptId: 'att-e2e-1',
                    chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '分析日志中...' } },
                  },
                })
                emitEvent('agent/assistant-stream', {
                  agent: { session },
                  frame: { type: 'end', attemptId: 'att-e2e-1' },
                })
                emitEvent('session/event', session, {
                  type: 'assistant/message',
                  data: {
                    turn,
                    step: 1,
                    message: {
                      role: 'assistant',
                      content: [
                        { type: 'reasoning', text: '分析日志中...' },
                        {
                          type: 'tool-call',
                          id: 'call_bash_1',
                          name: 'bash',
                          arguments: '{"command":"pnpm test"}',
                        },
                      ],
                    },
                  },
                })
                emitEvent('session/event', session, {
                  type: 'tool/call',
                  data: {
                    turn,
                    step: 1,
                    callId: 'call_bash_1',
                    name: 'bash',
                    arguments: '{"command":"pnpm test"}',
                  },
                })
                emitEvent('session/event', session, {
                  type: 'tool/result',
                  data: {
                    turn,
                    step: 1,
                    message: {
                      toolCallId: 'call_bash_1',
                      isError: false,
                      content: [{ type: 'text', text: 'PASS 10/10' }],
                    },
                  },
                })
                emitEvent('session/event', session, {
                  type: 'assistant/message',
                  data: {
                    turn,
                    step: 2,
                    message: {
                      role: 'assistant',
                      content: [{ type: 'text', text: finalReplyText }],
                    },
                  },
                })
                emitEvent('session/event', session, {
                  type: 'turn/end',
                  data: { turn, reason: { type: 'done' } },
                })
              })
            },
            abort: vi.fn(),
          }
          agents.set(opts.sessionId, agent)
          return {
            agent,
            dispose: vi.fn().mockResolvedValue(undefined),
          }
        },
        resume: vi.fn(),
        dispose: vi.fn(async () => {}),
      },
    } as unknown as Context

    const bot = store.upsertBot(
      LarkBotConfigSchema.parse({
        id: 'cot-e2e-bot',
        name: 'CoT-E2E',
        larkAppId: 'cli_cot_e2e',
        larkAppSecret: 'sec_demo',
        defaultWorkingDir: dir,
        agentPreset: 'standard',
        groupAccessMode: 'all_joined',
        useInteractiveCard: false,
        cotEnabled,
        cotToolResultEnabled: true,
      }),
    )

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
        syncGlobalCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    const sentReplies: SendLarkReplyInput[] = []
    const cotMock = createMockCotTransport()
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_e2e', connected: true },
      sendReply: vi.fn(async (input: SendLarkReplyInput) => {
        sentReplies.push(input)
        return { messageId: `om_reply_${sentReplies.length}` }
      }),
      addReaction: vi.fn(async () => 'react_1'),
      removeReaction: vi.fn(async () => {}),
      getUserName: vi.fn(async () => '测试同学'),
      getCachedUserName: vi.fn(() => '测试同学'),
      resolveUserSummary: vi.fn(async (openId: string) => ({ openId, name: '测试同学' })),
      createCotMessage: cotMock.transport.createCotMessage,
      appendCotEvents: cotMock.transport.appendCotEvents,
      completeCotMessage: cotMock.transport.completeCotMessage,
    } as unknown as LarkBotTransport

    // Inject active transport into connection pool
    const pool = (
      manager as unknown as {
        connections: {
          transports: Map<string, { config: typeof bot; transport: LarkBotTransport }>
        }
      }
    ).connections
    pool.transports.set(bot.id, { config: bot, transport: fakeTransport })

    return { dir, store, manager, bot, fakeTransport, sentReplies, cotMock }
  }

  it('creates, streams, and finishes native CoT bubble before delivering the final reply when enabled', async () => {
    const h = createPipelineHarness(true)
    try {
      const msg: InboundLarkMessage = {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_e2e',
        messageId: 'om_in_1',
        chatId: 'oc_group_cot',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_sender_1',
        senderType: 'user',
        text: '@_user_1 跑一下单测',
        rawContent: '{"text":"@_user_1 跑一下单测"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_e2e', name: 'CoT-E2E' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      }

      await h.manager.handleInbound(h.bot.id, h.fakeTransport, msg)

      expect(h.cotMock.created).toHaveLength(1)
      expect(h.cotMock.allEventTypes()).toContain('TOOL_CALL_START')
      expect(h.cotMock.allEventTypes()).toContain('TOOL_CALL_RESULT')
      expect(h.cotMock.allEventTypes().slice(-2)).toEqual(['REASONING_END', 'RUN_FINISHED'])
      expect(h.sentReplies).toHaveLength(1)
      expect(h.sentReplies[0]!.text).toBe('全部测试已通过。')
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  it('does not call Feishu CoT API when cotEnabled is false', async () => {
    const h = createPipelineHarness(false)
    try {
      const msg: InboundLarkMessage = {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_e2e',
        messageId: 'om_in_2',
        chatId: 'oc_group_cot',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_sender_1',
        senderType: 'user',
        text: '@_user_1 跑一下单测',
        rawContent: '{"text":"@_user_1 跑一下单测"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_e2e', name: 'CoT-E2E' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      }

      await h.manager.handleInbound(h.bot.id, h.fakeTransport, msg)

      expect(h.cotMock.created).toHaveLength(0)
      expect(h.sentReplies).toHaveLength(1)
      expect(h.sentReplies[0]!.text).toBe('全部测试已通过。')
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  it('streams native CoT bubble for active listener turns even when allowSilentEmptyReply is enabled', async () => {
    const h = createPipelineHarness(true)
    try {
      h.store.upsertGroup(
        LarkGroupConfigSchema.parse({
          key: `${h.bot.id}:oc_group_listener`,
          botId: h.bot.id,
          chatId: 'oc_group_listener',
          chatName: '发布观察群',
          enabled: true,
          cotEnabled: 'inherit',
          listener: {
            enabled: true,
            name: '变更观察',
            prompt: '检查发布依赖与监控',
            replyMode: 'reply',
            sessionMode: 'thread',
            allowSilentEmptyReply: true,
            autoCloseAfterCompletion: false,
            scope: 'all',
            mentionFilter: 'all',
            msgTypes: ['text', 'interactive'],
            senderTypes: ['user', 'bot'],
            debounceSeconds: 0,
          },
        }),
      )

      const msg: InboundLarkMessage = {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_e2e',
        messageId: 'om_listener_reply_1',
        chatId: 'oc_group_listener',
        chatType: 'group',
        msgType: 'interactive',
        senderOpenId: 'ou_pipeline_bot',
        senderType: 'bot',
        text: '[Pipeline] 开始-线上发布',
        rawContent: '{"title":"[Pipeline] 开始-线上发布"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      }

      await h.manager.handleInbound(h.bot.id, h.fakeTransport, msg)

      expect(h.cotMock.created).toHaveLength(1)
      expect(h.cotMock.created[0]).toMatchObject({
        chatId: 'oc_group_listener',
        originMessageId: 'om_listener_reply_1',
      })
      expect(h.cotMock.allEventTypes()).toContain('TOOL_CALL_START')
      expect(h.cotMock.allEventTypes().slice(-2)).toEqual(['REASONING_END', 'RUN_FINISHED'])
      expect(h.cotMock.completed).toHaveLength(0)
      expect(h.sentReplies).toHaveLength(1)
      expect(h.sentReplies[0]!.text).toBe('全部测试已通过。')
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  it('closes an already-opened listener CoT bubble cleanly as done with a silent notice when the turn ends with <no_reply/>', async () => {
    const h = createPipelineHarness(true, { finalReplyText: '<no_reply/>' })
    try {
      h.store.upsertGroup(
        LarkGroupConfigSchema.parse({
          key: `${h.bot.id}:oc_group_listener_silent`,
          botId: h.bot.id,
          chatId: 'oc_group_listener_silent',
          chatName: '发布观察群',
          enabled: true,
          cotEnabled: 'inherit',
          listener: {
            enabled: true,
            name: '变更观察',
            prompt: '检查发布依赖与监控',
            replyMode: 'reply',
            sessionMode: 'thread',
            allowSilentEmptyReply: true,
            autoCloseAfterCompletion: false,
            scope: 'all',
            mentionFilter: 'all',
            msgTypes: ['text', 'interactive'],
            senderTypes: ['user', 'bot'],
            debounceSeconds: 0,
          },
        }),
      )

      const msg: InboundLarkMessage = {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_e2e',
        messageId: 'om_listener_silent_1',
        chatId: 'oc_group_listener_silent',
        chatType: 'group',
        msgType: 'interactive',
        senderOpenId: 'ou_pipeline_bot',
        senderType: 'bot',
        text: '[Pipeline] 运行中-线上发布',
        rawContent: '{"title":"[Pipeline] 运行中-线上发布"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      }

      await h.manager.handleInbound(h.bot.id, h.fakeTransport, msg)

      expect(h.cotMock.created).toHaveLength(1)
      expect(h.cotMock.completed).toHaveLength(0)
      const allEvents = h.cotMock.appended.flatMap((b) => b.events)
      const finishEvent = allEvents.find((e) => e.event_type === 'RUN_FINISHED')
      expect(finishEvent).toBeDefined()
      expect(JSON.parse(finishEvent!.content)).toMatchObject({ status: 'done' })
      expect(
        allEvents.some(
          (e) => e.event_type === 'REASONING_MESSAGE_CONTENT' && e.content.includes('已核查，无需回复'),
        ),
      ).toBe(true)
      expect(h.sentReplies).toHaveLength(0)
      expect(h.store.listEvents(20).some((e) => e.kind === 'silent_skip')).toBe(true)
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  it('closes persisted orphan CoT bubbles during startup recoverStalePendingTurns cleanup', async () => {
    const h = createPipelineHarness(true)
    try {
      h.store.upsertPendingTurn({
        id: 'orphan-turn-1',
        botId: h.bot.id,
        chatId: 'oc_group_cot',
        messageId: 'om_orphan_in',
        routeKey: `${h.bot.larkAppId}:oc_group_cot`,
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        startedAtMs: Date.now() - 60_000,
        cotId: 'cot_stale_99',
        cotMessageId: 'om_cot_stale_99',
      })

      const inbound = (
        h.manager as unknown as {
          inbound: { recoverStalePendingTurns: (botId?: string) => Promise<number> }
        }
      ).inbound

      const recovered = await inbound.recoverStalePendingTurns(h.bot.id)
      expect(recovered).toBe(1)
      expect(h.cotMock.completed).toEqual([
        { cotId: 'cot_stale_99', messageId: 'om_cot_stale_99', reason: 'error' },
      ])
      expect(h.store.listPendingTurns()).toHaveLength(0)
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })
})

describe('CoT /stop and /cancel immediate single-reply turn termination', () => {
  interface ControlledTurnAgent {
    readonly sessionId: string
    readonly session: Session
    status: 'idle' | 'running'
    readonly followupCalls: Array<{ readonly turn: number; readonly userMsgId?: string }>
    readonly cancelCalls: Array<{ readonly cause: unknown; readonly opts?: unknown }>
    emitReasoning(turn: number, text: string): void
    finishTurn(turn: number, text: string): void
    abortTurn(turn: number, kind?: 'user' | 'disposed'): void
  }

  function createCancellablePipelineHarness(options: {
    readonly p2pSessionMode?: 'chat' | 'per_message'
    readonly groupSessionMode?: 'thread' | 'per_message' | 'chat'
    readonly autoAbortOnCancel?: boolean
    readonly cotEnabled?: boolean
    readonly addReaction?: (messageId: string, emojiType: string) => Promise<string | undefined>
    readonly cotOverrides?: Parameters<typeof createMockCotTransport>[0]
  } = {}) {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const agents = new Map<string, ControlledTurnAgent>()
    const createdAgents: ControlledTurnAgent[] = []
    let turnSeq = 0

    const emitEvent = (name: string, ...args: unknown[]) => {
      for (const fn of [...(eventListeners.get(name) ?? [])]) fn(...args)
    }

    const ctx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: (key: string) => {
        if (key === 'workspaceRegistry') {
          return {
            list: () => [],
            archivedSessionIds: [] as string[],
            create: async (_cwd: string, title?: string) => ({
              id: 'ws-cot-stop',
              title: title ?? 'demo',
              cwd: dir,
              sessionIds: [] as string[],
              setTitle: vi.fn(),
              attachSession: vi.fn(),
            }),
            archiveSession: vi.fn().mockReturnValue(true),
          }
        }
        return undefined
      },
      inject: vi.fn(),
      effect: () => () => {},
      on: (name: string, fn: (...args: unknown[]) => void) => {
        let set = eventListeners.get(name)
        if (!set) {
          set = new Set()
          eventListeners.set(name, set)
        }
        set.add(fn)
        return () => {
          set!.delete(fn)
        }
      },
      sessions: { get: (id: string) => agents.get(id)?.session },
      agents: {
        get: (id: string) => agents.get(id),
        create: async (opts: { sessionId: string; meta: { cwd: string; agentPreset: string } }) => {
          const session = {
            id: opts.sessionId,
            header: { cwd: opts.meta.cwd, agentPreset: opts.meta.agentPreset },
            snapshotEvents: () => [],
          } as unknown as Session
          let currentTurn: number | undefined
          const agent: ControlledTurnAgent & {
            followup: (userMsg: { id?: string }) => void
            cancel: (cause: unknown, cancelOpts?: unknown) => void
          } = {
            sessionId: opts.sessionId,
            session,
            status: 'idle',
            followupCalls: [],
            cancelCalls: [],
            followup: (userMsg: { id?: string }) => {
              const turn = ++turnSeq
              currentTurn = turn
              agent.status = 'running'
              agent.followupCalls.push({
                turn,
                ...(userMsg.id ? { userMsgId: userMsg.id } : {}),
              })
              queueMicrotask(() => {
                emitEvent('session/event', session, { type: 'turn/start', data: { turn } })
                emitEvent('session/event', session, {
                  type: 'user/message',
                  data: { id: userMsg.id, turn },
                })
                emitEvent('agent/assistant-stream', {
                  agent: { session },
                  frame: { type: 'start', attemptId: `att-${turn}`, turn, step: 1 },
                })
                emitEvent('agent/assistant-stream', {
                  agent: { session },
                  frame: {
                    type: 'chunk',
                    attemptId: `att-${turn}`,
                    chunk: { type: 'reasoning-delta', index: 0, text: '正在分析任务...' },
                  },
                })
              })
            },
            cancel: (cause: unknown, cancelOpts?: unknown) => {
              agent.cancelCalls.push({ cause, ...(cancelOpts ? { opts: cancelOpts } : {}) })
              if (options.autoAbortOnCancel !== false && currentTurn !== undefined && agent.status === 'running') {
                const t = currentTurn
                agent.status = 'idle'
                queueMicrotask(() => {
                  emitEvent('session/event', session, {
                    type: 'turn/end',
                    data: { turn: t, reason: { kind: 'aborted', reason: { kind: 'user' } } },
                  })
                })
              }
            },
            emitReasoning: (turn: number, text: string) => {
              emitEvent('agent/assistant-stream', {
                agent: { session },
                frame: {
                  type: 'chunk',
                  attemptId: `att-${turn}`,
                  chunk: { type: 'reasoning-delta', index: 0, text },
                },
              })
            },
            finishTurn: (turn: number, text: string) => {
              agent.status = 'idle'
              emitEvent('session/event', session, {
                type: 'assistant/message',
                data: {
                  turn,
                  step: 1,
                  message: { role: 'assistant', content: [{ type: 'text', text }] },
                },
              })
              emitEvent('session/event', session, {
                type: 'turn/end',
                data: { turn, reason: { kind: 'completed' } },
              })
            },
            abortTurn: (turn: number, kind: 'user' | 'disposed' = 'user') => {
              agent.status = 'idle'
              emitEvent('session/event', session, {
                type: 'turn/end',
                data: { turn, reason: { kind: 'aborted', reason: { kind } } },
              })
            },
          }
          agents.set(opts.sessionId, agent)
          createdAgents.push(agent)
          return {
            agent,
            dispose: vi.fn().mockResolvedValue(undefined),
          }
        },
        resume: vi.fn(),
        dispose: vi.fn(async () => {}),
      },
    } as unknown as Context

    const bot = store.upsertBot(
      LarkBotConfigSchema.parse({
        id: 'cot-stop-bot',
        name: 'CoT-Stop',
        larkAppId: 'cli_cot_stop',
        larkAppSecret: 'sec_demo',
        defaultWorkingDir: dir,
        agentPreset: 'standard',
        groupAccessMode: 'all_joined',
        p2pSessionMode: options.p2pSessionMode ?? 'chat',
        groupSessionMode: options.groupSessionMode ?? 'thread',
        useInteractiveCard: false,
        cotEnabled: options.cotEnabled ?? true,
        cotToolResultEnabled: true,
        receivedReactionEmoji: 'OnIt',
      }),
    )

    const manager = new LarkBridgeManager(
      ctx,
      {
        dataDir: dir,
        publicBaseUrl: 'http://127.0.0.1:3880',
        idleSweepIntervalMs: 0,
        maxAuditEvents: 200,
        autoInstallCliAndSkill: false,
        syncGlobalCliAndSkill: false,
        enableInstanceLock: false,
      },
      store,
    )

    const sentReplies: SendLarkReplyInput[] = []
    const addedReactions: Array<{ messageId: string; emojiType: string }> = []
    const removedReactions: Array<{ messageId: string; reactionId: string }> = []
    const cotMock = createMockCotTransport(options.cotOverrides)
    let reactSeq = 0
    const fakeTransport = {
      state: { botOpenId: 'ou_bot_stop', connected: true },
      sendReply: vi.fn(async (input: SendLarkReplyInput) => {
        sentReplies.push(input)
        return { messageId: `om_reply_${sentReplies.length}` }
      }),
      addReaction: vi.fn(async (messageId: string, emojiType: string) => {
        addedReactions.push({ messageId, emojiType })
        if (options.addReaction) {
          return options.addReaction(messageId, emojiType)
        }
        return `react_${++reactSeq}`
      }),
      removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
        removedReactions.push({ messageId, reactionId })
      }),
      getUserName: vi.fn(async () => '测试同学'),
      getCachedUserName: vi.fn(() => '测试同学'),
      resolveUserSummary: vi.fn(async (openId: string) => ({ openId, name: '测试同学' })),
      createCotMessage: cotMock.transport.createCotMessage,
      appendCotEvents: cotMock.transport.appendCotEvents,
      completeCotMessage: cotMock.transport.completeCotMessage,
    } as unknown as LarkBotTransport

    const pool = (
      manager as unknown as {
        connections: {
          transports: Map<string, { config: typeof bot; transport: LarkBotTransport }>
        }
      }
    ).connections
    pool.transports.set(bot.id, { config: bot, transport: fakeTransport })

    return {
      dir,
      store,
      manager,
      bot,
      fakeTransport,
      sentReplies,
      addedReactions,
      removedReactions,
      cotMock,
      createdAgents,
    }
  }

  it('immediately aborts the active turn on @bot /stop, closes CoT as interrupted, acknowledges via OK reaction without reply spam, and records no error', async () => {
    const h = createCancellablePipelineHarness()
    try {
      const turn1Promise = h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_turn_1',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_root_stop',
        threadId: 'omt_stop_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 整理完整设计方案',
        rawContent: '{"text":"@_user_1 整理完整设计方案"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      // Wait until Turn 1 has spawned the agent and opened its native CoT bubble.
      for (let i = 0; i < 40 && h.cotMock.created.length === 0; i += 1) {
        await sleep(10)
      }
      expect(h.createdAgents).toHaveLength(1)
      expect(h.cotMock.created).toHaveLength(1)

      // Simulate clicking Feishu CoT Stop button (`@bot /stop` inside the same thread).
      await h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_stop_click',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_root_stop',
        threadId: 'omt_stop_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await turn1Promise

      // Only Turn 1 ever invoked agent.followup; `/stop` was intercepted before LLM.
      expect(h.createdAgents[0]!.followupCalls).toHaveLength(1)
      expect(h.createdAgents[0]!.cancelCalls.length).toBeGreaterThanOrEqual(1)

      // CoT bubble already displays interrupted terminal state -> acknowledge /stop via OK reaction only (zero reply spam).
      expect(h.sentReplies).toHaveLength(0)
      expect(h.addedReactions).toContainEqual({ messageId: 'om_stop_click', emojiType: 'OK' })

      // CoT bubble closed with RUN_FINISHED(status: 'interrupted') + completeCotMessage('error').
      const runFinishedEvents = h.cotMock.appended
        .flatMap((b) => b.events)
        .filter((e) => e.event_type === 'RUN_FINISHED')
      expect(runFinishedEvents).toHaveLength(1)
      expect(JSON.parse(runFinishedEvents[0]!.content)).toMatchObject({ status: 'interrupted' })
      expect(h.cotMock.completed).toEqual([
        { cotId: 'cot_1', messageId: 'om_cot_1', reason: 'error' },
      ])

      // Reaction cleaned up and ZERO error audit events recorded.
      expect(h.removedReactions).toEqual([{ messageId: 'om_turn_1', reactionId: 'react_1' }])
      const events = h.store.listEvents({ botId: h.bot.id, limit: 50 })
      expect(events.some((e) => e.kind === 'error')).toBe(false)
      expect(events.some((e) => e.kind === 'command' && e.summary === '/stop')).toBe(true)

      // Second /stop when idle is idempotent and spawns no CoT or LLM turn.
      await h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_stop_again',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_root_stop',
        threadId: 'omt_stop_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      expect(h.createdAgents[0]!.followupCalls).toHaveLength(1)
      expect(h.cotMock.created).toHaveLength(1)
      expect(h.sentReplies).toHaveLength(1)
      expect(h.sentReplies[0]!.text).toBe('当前没有运行中的任务。')
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  it('cancels both the running turn and queued follow-up turns in the same thread without leaking replies', async () => {
    const h = createCancellablePipelineHarness()
    try {
      const turn1 = h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_q_1',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_q_root',
        threadId: 'omt_q_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 第一条长任务',
        rawContent: '{"text":"@_user_1 第一条长任务"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      for (let i = 0; i < 40 && h.createdAgents.length === 0; i += 1) {
        await sleep(10)
      }
      await sleep(20)

      // Queue a second message behind Turn 1 on the same thread.
      const turn2 = h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_q_2',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_q_root',
        threadId: 'omt_q_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 第二条追加任务',
        rawContent: '{"text":"@_user_1 第二条追加任务"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await sleep(30)

      // Stop cancels BOTH Turn 1 and queued Turn 2.
      await h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_q_stop',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_q_root',
        threadId: 'omt_q_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await Promise.all([turn1, turn2])

      expect(h.createdAgents[0]!.followupCalls).toHaveLength(1)
      expect(h.sentReplies).toHaveLength(0)
      expect(h.addedReactions).toContainEqual({ messageId: 'om_q_stop', emojiType: 'OK' })
      expect(h.removedReactions.map((r) => r.messageId).sort()).toEqual(['om_q_1', 'om_q_2'])
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })

  it('supports P2P per_message /stop and sender-scoped group top-level /stop fallback without touching other users', async () => {
    // 1. P2P per_message mode
    const p2p = createCancellablePipelineHarness({ p2pSessionMode: 'per_message' })
    try {
      const p2pTurn = p2p.manager.handleInbound(p2p.bot.id, p2p.fakeTransport, {
        botId: p2p.bot.id,
        larkAppId: p2p.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_p2p_1',
        chatId: 'oc_p2p_1',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_user_p2p',
        senderType: 'user',
        text: '深度调研架构演进',
        rawContent: '{"text":"深度调研架构演进"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      for (let i = 0; i < 40 && p2p.createdAgents.length === 0; i += 1) {
        await sleep(10)
      }
      await sleep(20)

      await p2p.manager.handleInbound(p2p.bot.id, p2p.fakeTransport, {
        botId: p2p.bot.id,
        larkAppId: p2p.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_p2p_stop',
        chatId: 'oc_p2p_1',
        chatType: 'p2p',
        msgType: 'text',
        senderOpenId: 'ou_user_p2p',
        senderType: 'user',
        text: '/stop',
        rawContent: '{"text":"/stop"}',
        mentions: [],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await p2pTurn

      expect(p2p.sentReplies).toHaveLength(0)
      expect(p2p.addedReactions).toContainEqual({ messageId: 'om_p2p_stop', emojiType: 'OK' })
    } finally {
      await p2p.manager.stop()
      p2p.store.close()
    }

    // 2. Group top-level /stop (mobile Feishu bug) stops only same sender's thread, acknowledges via OK reaction without spawning a stray top-level topic, and leaves other user untouched
    const grp = createCancellablePipelineHarness()
    try {
      const turnA = grp.manager.handleInbound(grp.bot.id, grp.fakeTransport, {
        botId: grp.bot.id,
        larkAppId: grp.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_a_1',
        chatId: 'oc_grp_mobile',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_a_root',
        threadId: 'omt_a',
        senderOpenId: 'ou_user_a',
        senderType: 'user',
        text: '@_user_1 用户 A 的任务',
        rawContent: '{"text":"@_user_1 用户 A 的任务"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      const turnB = grp.manager.handleInbound(grp.bot.id, grp.fakeTransport, {
        botId: grp.bot.id,
        larkAppId: grp.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_b_1',
        chatId: 'oc_grp_mobile',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_b_root',
        threadId: 'omt_b',
        senderOpenId: 'ou_user_b',
        senderType: 'user',
        text: '@_user_1 用户 B 的任务',
        rawContent: '{"text":"@_user_1 用户 B 的任务"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      for (let i = 0; i < 40 && grp.createdAgents.length < 2; i += 1) {
        await sleep(10)
      }
      await sleep(20)

      // Mobile client sends `@bot /stop` to top-level without rootId/threadId on behalf of User A.
      await grp.manager.handleInbound(grp.bot.id, grp.fakeTransport, {
        botId: grp.bot.id,
        larkAppId: grp.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_mobile_stop',
        chatId: 'oc_grp_mobile',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_a',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await turnA

      // User B's turn is still running and finishes normally!
      const agentB = grp.createdAgents.find((a) => a.status === 'running')
      expect(agentB).toBeDefined()
      agentB!.finishTurn(agentB!.followupCalls[0]!.turn, '用户 B 的最终回复')
      await turnB

      expect(grp.addedReactions).toContainEqual({ messageId: 'om_mobile_stop', emojiType: 'OK' })
      expect(grp.sentReplies.map((r) => r.text)).toEqual(['用户 B 的最终回复'])
    } finally {
      await grp.manager.stop()
      grp.store.close()
    }
  })

  it('falls back to text stop reply when no CoT bubble was closed or reaction ack fails', async () => {
    // 1. CoT disabled -> no CoT bubble closed, must send text reply
    const noCot = createCancellablePipelineHarness({ cotEnabled: false })
    try {
      const turn = noCot.manager.handleInbound(noCot.bot.id, noCot.fakeTransport, {
        botId: noCot.bot.id,
        larkAppId: noCot.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_nocot_1',
        chatId: 'oc_group_nocot',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_nocot_root',
        threadId: 'omt_nocot_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 普通任务',
        rawContent: '{"text":"@_user_1 普通任务"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      for (let i = 0; i < 40 && noCot.createdAgents.length === 0; i += 1) {
        await sleep(10)
      }
      await sleep(20)

      await noCot.manager.handleInbound(noCot.bot.id, noCot.fakeTransport, {
        botId: noCot.bot.id,
        larkAppId: noCot.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_nocot_stop',
        chatId: 'oc_group_nocot',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_nocot_root',
        threadId: 'omt_nocot_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await turn

      expect(noCot.cotMock.created).toHaveLength(0)
      expect(noCot.addedReactions.some((r) => r.messageId === 'om_nocot_stop')).toBe(false)
      expect(noCot.sentReplies.map((r) => r.text)).toEqual(['已停止当前任务。'])
    } finally {
      await noCot.manager.stop()
      noCot.store.close()
    }

    // 2. CoT bubble closed, but addReaction returns undefined -> gracefully falls back to text reply
    const failedReact = createCancellablePipelineHarness({
      addReaction: async (messageId) => (messageId === 'om_react_fail_stop' ? undefined : 'rx_ok'),
    })
    try {
      const turn = failedReact.manager.handleInbound(failedReact.bot.id, failedReact.fakeTransport, {
        botId: failedReact.bot.id,
        larkAppId: failedReact.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_react_fail_1',
        chatId: 'oc_group_rfail',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_rfail_root',
        threadId: 'omt_rfail_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 表情失败兜底',
        rawContent: '{"text":"@_user_1 表情失败兜底"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      for (let i = 0; i < 40 && failedReact.cotMock.created.length === 0; i += 1) {
        await sleep(10)
      }

      await failedReact.manager.handleInbound(failedReact.bot.id, failedReact.fakeTransport, {
        botId: failedReact.bot.id,
        larkAppId: failedReact.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_react_fail_stop',
        chatId: 'oc_group_rfail',
        chatType: 'group',
        msgType: 'text',
        rootId: 'om_rfail_root',
        threadId: 'omt_rfail_1',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 /stop',
        rawContent: '{"text":"@_user_1 /stop"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })
      await turn

      expect(failedReact.addedReactions).toContainEqual({
        messageId: 'om_react_fail_stop',
        emojiType: 'OK',
      })
      expect(failedReact.sentReplies.map((r) => r.text)).toEqual(['已停止当前任务。'])
    } finally {
      await failedReact.manager.stop()
      failedReact.store.close()
    }

    // 3. CoT remote close fails (both appendCotEvents and completeCotMessage reject) -> falls back to text reply
    let appendCalls = 0
    const failedCotClose = createCancellablePipelineHarness({
      cotOverrides: {
        appendCotEvents: vi.fn(async () => {
          appendCalls += 1
          if (appendCalls > 1) throw new Error('cot append network error')
          return { alreadyTerminal: false }
        }),
        completeCotMessage: vi.fn(async () => {
          throw new Error('cot complete network error')
        }),
      },
    })
    try {
      const turn = failedCotClose.manager.handleInbound(
        failedCotClose.bot.id,
        failedCotClose.fakeTransport,
        {
          botId: failedCotClose.bot.id,
          larkAppId: failedCotClose.bot.larkAppId,
          botOpenId: 'ou_bot_stop',
          messageId: 'om_cotfail_1',
          chatId: 'oc_group_cotfail',
          chatType: 'group',
          msgType: 'text',
          rootId: 'om_cotfail_root',
          threadId: 'omt_cotfail_1',
          senderOpenId: 'ou_user_1',
          senderType: 'user',
          text: '@_user_1 收口失败兜底',
          rawContent: '{"text":"@_user_1 收口失败兜底"}',
          mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
          imageKeys: [],
          createTimeMs: Date.now(),
        },
      )
      for (let i = 0; i < 40 && failedCotClose.cotMock.created.length === 0; i += 1) {
        await sleep(10)
      }

      await failedCotClose.manager.handleInbound(
        failedCotClose.bot.id,
        failedCotClose.fakeTransport,
        {
          botId: failedCotClose.bot.id,
          larkAppId: failedCotClose.bot.larkAppId,
          botOpenId: 'ou_bot_stop',
          messageId: 'om_cotfail_stop',
          chatId: 'oc_group_cotfail',
          chatType: 'group',
          msgType: 'text',
          rootId: 'om_cotfail_root',
          threadId: 'omt_cotfail_1',
          senderOpenId: 'ou_user_1',
          senderType: 'user',
          text: '@_user_1 /stop',
          rawContent: '{"text":"@_user_1 /stop"}',
          mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
          imageKeys: [],
          createTimeMs: Date.now(),
        },
      )
      await turn

      expect(failedCotClose.addedReactions.some((r) => r.messageId === 'om_cotfail_stop')).toBe(false)
      expect(failedCotClose.sentReplies.map((r) => r.text)).toEqual(['已停止当前任务。'])
    } finally {
      await failedCotClose.manager.stop()
      failedCotClose.store.close()
    }
  })

  it('notifies once with lifecycle telemetry when an active turn is cancelled externally (e.g. Web UI)', async () => {
    const h = createCancellablePipelineHarness()
    try {
      const turn = h.manager.handleInbound(h.bot.id, h.fakeTransport, {
        botId: h.bot.id,
        larkAppId: h.bot.larkAppId,
        botOpenId: 'ou_bot_stop',
        messageId: 'om_webui_1',
        chatId: 'oc_group_stop',
        chatType: 'group',
        msgType: 'text',
        senderOpenId: 'ou_user_1',
        senderType: 'user',
        text: '@_user_1 执行任务',
        rawContent: '{"text":"@_user_1 执行任务"}',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_stop', name: 'CoT-Stop' }],
        imageKeys: [],
        createTimeMs: Date.now(),
      })

      for (let i = 0; i < 40 && h.createdAgents.length === 0; i += 1) {
        await sleep(10)
      }
      await sleep(20)

      // External cancel from Web UI (does not go through Feishu /stop command)
      h.createdAgents[0]!.abortTurn(h.createdAgents[0]!.followupCalls[0]!.turn, 'user')
      await turn

      expect(h.sentReplies).toHaveLength(1)
      expect(h.sentReplies[0]!.text).toBe('本轮执行已被手动停止，可重新回复继续。')
      const events = h.store.listEvents({ botId: h.bot.id, limit: 20 })
      expect(events.some((e) => e.kind === 'error')).toBe(false)
      expect(events.some((e) => e.kind === 'lifecycle' && e.summary.includes('用户手动停止'))).toBe(true)
    } finally {
      await h.manager.stop()
      h.store.close()
    }
  })
})
