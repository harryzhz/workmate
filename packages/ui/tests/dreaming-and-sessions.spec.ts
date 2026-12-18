import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => {
  const stub = () => null
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true
        if (prop === 'then' || typeof prop === 'symbol') return undefined
        return stub
      },
      has: (_target, prop) => typeof prop === 'string' && prop !== 'then',
      getOwnPropertyDescriptor: (_target, prop) =>
        typeof prop === 'string' && prop !== 'then'
          ? { configurable: true, enumerable: true, value: stub }
          : undefined,
    },
  )
})

import { newBotConfig } from '../src/components/BotConfigDialog.js'
import { buildDreamStatusPresentation, cleanSummaryDetail } from '../src/components/ExperimentalSection.js'
import { formatDuration } from '../src/state.js'
import { mergeSessionRows } from '../src/views/SessionsView.js'
import type { DreamRunState, SessionBinding, TriageSession } from '../src/types.js'

describe('Dreaming status presentation & unified SessionsView merging', () => {
  it('splits legacy and structured Dreaming summaries into a clear header and note', () => {
    const succeeded: DreamRunState = {
      botId: 'bot-1',
      status: 'succeeded',
      lastDreamAtMs: Date.now(),
      lastSessionId: 'sess-dream-1',
      lastProcessedCount: 9,
      lastSummary: '已整理 9 个会话 · 已完成只读核查；巡检 11 个仓库。',
      processedSessionIds: ['s1'],
    }
    const view = buildDreamStatusPresentation(succeeded, '', false)
    expect(view).not.toBeNull()
    expect(view?.dot).toBe('done')
    expect(view?.title).toContain('已整理 9 个会话')
    expect(view?.detail).toBe('已完成只读核查；巡检 11 个仓库。')

    const failed = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'failed',
        lastSummary: '整理失败：模型鉴权失败',
        processedSessionIds: [],
      },
      '',
      false,
    )
    expect(failed).toMatchObject({
      dot: 'error',
      detail: '模型鉴权失败',
      isError: true,
    })

    const running = buildDreamStatusPresentation(succeeded, '', true)
    expect(running?.dot).toBe('ongoing')
    expect(running?.title).toBe('正在整理记忆…')
    expect(running?.detail).toBe('正在盘点增量会话与代码库并整理记忆…')

    const runningWithLiveProgress = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'running',
        lastSummary: '正在执行 Dreaming 阶段一 · 增量提炼（3 个会话）…',
        processedSessionIds: [],
      },
      '',
      true,
    )
    expect(runningWithLiveProgress).toMatchObject({
      dot: 'ongoing',
      title: '正在整理记忆…',
      detail: '正在执行 Dreaming 阶段一 · 增量提炼（3 个会话）…',
    })

    const cancelled = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'failed',
        lastSummary: '整理已取消',
        processedSessionIds: [],
      },
      '',
      false,
    )
    expect(cancelled).toMatchObject({
      dot: 'idle',
      title: '最近整理已取消',
      detail: '本次整理已手动取消，可随时重新触发。',
    })
    expect(cancelled?.isError).toBeUndefined()

    // Failed and cancelled states MUST use `lastCheckedDateKey` rather than stale `lastDreamAtMs`
    const staleSuccessMs = Date.parse('2026-12-08T03:00:00+08:00')
    const cancelledWithStaleSuccess = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'failed',
        lastDreamAtMs: staleSuccessMs,
        lastCheckedDateKey: '2026-12-11',
        lastSummary: '整理已取消',
        processedSessionIds: ['s1'],
      },
      '',
      false,
    )
    expect(cancelledWithStaleSuccess).toMatchObject({
      dot: 'idle',
      title: '最近整理已取消 · 2026-12-11',
      detail: '本次整理已手动取消，可随时重新触发。',
    })
    expect(cancelledWithStaleSuccess?.title).not.toContain('03:00')
    expect(cancelledWithStaleSuccess?.title).not.toContain('12-08')

    const failedWithStaleSuccess = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'failed',
        lastDreamAtMs: staleSuccessMs,
        lastCheckedDateKey: '2026-12-11',
        lastSummary: '整理失败：模型鉴权失败',
        processedSessionIds: ['s1'],
      },
      '',
      false,
    )
    expect(failedWithStaleSuccess).toMatchObject({
      dot: 'error',
      title: '最近整理失败 · 2026-12-11',
      detail: '模型鉴权失败',
      isError: true,
    })
    expect(failedWithStaleSuccess?.title).not.toContain('03:00')

    const failedWithoutDateKey = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'failed',
        lastDreamAtMs: staleSuccessMs,
        lastSummary: '整理失败：网络异常',
        processedSessionIds: ['s1'],
      },
      '',
      false,
    )
    expect(failedWithoutDateKey).toMatchObject({
      dot: 'error',
      title: '最近整理失败',
      detail: '网络异常',
      isError: true,
    })

    const skipped = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'skipped',
        lastCheckedDateKey: '2026-11-23',
        lastSummary: '增量会话 1 个（未达阈值 2），已静默跳过',
        processedSessionIds: [],
      },
      '',
      false,
    )
    expect(skipped).toMatchObject({
      dot: 'idle',
      title: '上次检查 2026-11-23',
      detail: '增量会话 1 个（未达阈值 2），已静默跳过',
    })

    const err = buildDreamStatusPresentation(succeeded, '网络连接超时', false)
    expect(err).toMatchObject({ dot: 'error', title: '运行异常', detail: '网络连接超时', isError: true })

    const structured = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'succeeded',
        lastDreamAtMs: Date.now(),
        lastProcessedCount: 6,
        lastSummary: '已整理 6 个会话（新增 2 · 纠偏 1） · - **发布红线**：统一检查 `P95` 延迟。',
        processedSessionIds: ['s1'],
      },
      '',
      false,
    )
    expect(structured?.title).toContain('已整理 6 个会话 · 新增 2 · 纠偏 1')
    expect(structured?.detail).toBe('发布红线：统一检查 P95 延迟。')

    const multiBatch = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'succeeded',
        lastDreamAtMs: Date.now(),
        lastProcessedCount: 28,
        lastSummary: '已整理 28 个会话（2 批）（新增 3 · 提醒 +2） · 已完成全库核验并创建白天提醒。',
        processedSessionIds: ['s1'],
        proactiveStats: {
          batchesRun: 2,
          backlogRemaining: 0,
          remindersCreated: 2,
          worktreesCreated: 0,
          deepConsolidated: true,
          openLoopsAudited: true,
        },
      },
      '',
      false,
    )
    expect(multiBatch?.title).toContain('已整理 28 个会话（2 批） · 新增 3 · 提醒 +2')
    expect(multiBatch?.detail).toBe('已完成全库核验并创建白天提醒。')

    const partialSkip = buildDreamStatusPresentation(
      {
        botId: 'bot-1',
        status: 'succeeded',
        lastDreamAtMs: Date.now(),
        lastProcessedCount: 41,
        lastSummary: '已整理 41 个会话（3 批）（新增 4 · 跳过阶段三） · 阶段二深度验真已完成。',
        processedSessionIds: ['s1'],
        proactiveStats: {
          batchesRun: 3,
          backlogRemaining: 0,
          remindersCreated: 0,
          worktreesCreated: 0,
          deepConsolidated: true,
          openLoopsAudited: false,
          maxDurationMinutes: 45,
          skippedStages: [
            {
              stage: 'proactive_audit',
              label: '阶段三 · 前瞻盘点',
              reason: 'duration_budget',
              detail: '已达总时长上限 45m（已用 51m），跳过前瞻盘点',
            },
          ],
        },
      },
      '',
      false,
    )
    expect(partialSkip?.dot).toBe('warning')
    expect(partialSkip?.title).toContain('跳过阶段三')
    expect(partialSkip?.title.match(/跳过阶段三/g)).toHaveLength(1)
    expect(partialSkip?.warningDetail).toBe(
      '阶段三 · 前瞻盘点：已达总时长上限 45m（已用 51m），跳过前瞻盘点',
    )
    expect(partialSkip?.detail).toBe('阶段二深度验真已完成。')

    expect(
      cleanSummaryDetail('已核查 [open-loops-snapshot.md](/Users/demo/open-loops-snapshot.md) 与 **关键指标**'),
    ).toBe('已核查 open-loops-snapshot.md 与 关键指标')
    expect(cleanSummaryDetail('已核查 [open-loops-s…')).toBe('已核查 [open-loops-s…')
    expect(cleanSummaryDetail('已核查 [open-loops-snapshot.md](/Users/demo/trunc')).toBe(
      '已核查 open-loops-snapshot.md',
    )
    expect(formatDuration(244_000)).toBe('4m 4s')
    expect(formatDuration(120_000)).toBe('2m')
    expect(formatDuration(4500)).toBe('4.5s')
  })

  it('merges chat bindings and triage sessions in reverse chronological order and respects filters', () => {
    const bindings: SessionBinding[] = [
      {
        routeKey: 'bot-1:oc_team',
        botId: 'bot-1',
        botName: '研发助手',
        chatId: 'oc_team',
        chatName: '研发协作群',
        workspaceName: 'demo',
        sessionId: 'sess-chat-1',
        agentPreset: 'standard',
        workingDir: '/Users/demo/project',
        trigger: 'mention',
        lastActivityMs: 2000,
      },
    ]

    const triages: TriageSession[] = [
      {
        sessionId: 'sess-triage-1',
        botId: 'bot-1',
        botName: '研发助手',
        chatId: 'oc_team',
        chatName: '研发协作群',
        workspaceName: 'demo',
        workingDir: '/Users/demo/project',
        routeKey: 'bot-1:oc_team:om_1',
        trigger: 'listener',
        action: 'silent',
        reason: '日常确认语',
        provider: 'deepseek',
        model: 'deepseek-chat',
        durationMs: 320,
        createdAtMs: 2400,
        lastActivityMs: 2500,
      },
    ]

    const rowId = (r: ReturnType<typeof mergeSessionRows>[number]) =>
      r.kind === 'chat' ? r.binding.sessionId : r.triage.sessionId

    const all = mergeSessionRows(bindings, 'all', triages)
    expect(all.map(rowId)).toEqual(['sess-triage-1', 'sess-chat-1'])

    const chatOnly = mergeSessionRows(bindings, 'chat', triages)
    expect(chatOnly.map(rowId)).toEqual(['sess-chat-1'])

    const triageOnly = mergeSessionRows(bindings, 'triage', triages)
    expect(triageOnly.map(rowId)).toEqual(['sess-triage-1'])
  })

  it('initializes newBotConfig with Citlalin-aligned defaults across conversation, triage, tier routing, dreaming & proactive', () => {
    const runtimes = [
      { id: 'standard', name: '标准模式', kind: 'native' as const, isDefault: true, defaultModel: 'deepseek-chat' },
      { id: 'agy', name: 'Antigravity', kind: 'external' as const, isDefault: false, providerId: 'agy-cli', defaultModel: 'gemini-4-neon' },
      { id: 'codex', name: 'Codex', kind: 'external' as const, isDefault: false, providerId: 'codex-cli', defaultModel: 'gpt-6.1-sol' },
    ]
    const draft = newBotConfig(runtimes[0], [], runtimes)
    expect(draft).toMatchObject({
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      groupAccessMode: 'configured_only',
      mentionTriggerMode: 'mention_and_active_thread',
      groupSessionMode: 'thread',
      idleCloseMinutes: 720,
      groupReplyMode: 'reply',
      receivedReactionEmoji: 'OnIt',
      adminCliControlEnabled: true,
      cotEnabled: true,
      cotToolResultEnabled: true,
      sendIntermediateMessages: false,
      useInteractiveCard: true,
      dshSessionLinkInCard: true,
      sessionLinkGuestReadOnly: true,
      replyFooterEnabled: true,
      replyFooterModel: true,
      replyFooterSignature: true,
      signature: 'AI 可能出错，请谨慎判断结果~',
      router: expect.objectContaining({
        enabled: false,
        scope: 'all_group',
        timeoutMs: 15_000,
        tierRouting: expect.objectContaining({
          enabled: false,
          presetKey: 'recommended',
          bypassTier: 'default',
        }),
      }),
      experimental: {
        dreaming: expect.objectContaining({
          enabled: true,
          scheduleTime: '03:00',
          maxSessionsPerRun: 0,
          maxCharsPerSession: 5000,
          maxRemindersPerRun: 5,
          deepConsolidation: true,
          memorySoftLimit: 100,
          reasoningEffort: 'high',
        }),
        proactive: expect.objectContaining({
          remindersEnabled: true,
          reminderCreationMode: 'silent',
          quietHoursEnabled: true,
          quietHoursStart: '00:00',
          quietHoursEnd: '08:00',
          skipNonWorkdays: false,
          autoCodeEnabled: true,
          branchPrefix: 'agent/',
        }),
      },
    })
    expect('longTurnProgressNotice' in draft).toBe(false)
    expect(draft.router.tierRouting?.tiers.standard.targets).toEqual([
      expect.objectContaining({ agentPreset: 'agy', model: 'gemini-4-neon', reasoningEffort: 'xhigh', weight: 70 }),
      expect.objectContaining({ agentPreset: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh', weight: 30 }),
    ])
  })
})
