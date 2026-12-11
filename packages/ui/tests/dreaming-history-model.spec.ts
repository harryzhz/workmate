import { describe, expect, it } from 'vitest'
import {
  clampDrawerWidth,
  computeDefaultDrawerWidth,
  DRAWER_WIDTH_STORAGE_KEY,
  extractCleanInputExcerpt,
  extractShellCommandFromTool,
  readPersistedDrawerWidth,
  unwrapShellToolOutput,
  writePersistedDrawerWidth,
} from '../src/components/session-preview-width.js'
import type { BotRecord, DreamSession, SessionPreviewItem } from '../src/types.js'
import {
  DREAM_NO_SESSION_PREFIX,
  buildDreamingDateGroups,
  buildDreamOutputBadges,
  buildDreamTimelineRows,
  collectDreamingBotFacets,
  collectDreamingDateFacets,
  filterDreamSessions,
  formatCompactStageLabel,
  formatCompactTokens,
  formatDreamDateHeading,
  formatDreamSkippedBadgeText,
  groupPreviewTimeline,
  isCancelledDreamSession,
  isSyntheticDreamRecordId,
  resolveDreamDateKey,
  resolveDreamSkippedStages,
  resolveDreamStages,
  summarizeToolCallPreview,
} from '../src/views/dreaming-history-model.js'

function makeDream(overrides: Partial<DreamSession> & Pick<DreamSession, 'sessionId' | 'botId'>): DreamSession {
  return {
    botName: overrides.botId,
    workspaceName: 'demo-repo',
    workingDir: '/Users/demo/repo',
    agentPreset: 'codex',
    status: 'succeeded',
    outcome: 'memory_updated',
    dateKey: '2026-12-01',
    processedCount: 6,
    createdAtMs: Date.parse('2026-12-01T03:00:00+08:00'),
    lastActivityMs: Date.parse('2026-12-01T03:15:00+08:00'),
    durationMs: 900_000,
    ...overrides,
  }
}

describe('MemoryDreamingView pure history model & preview timeline helpers', () => {
  const bots = [
    { id: 'bot-a', name: '研发助手' },
    { id: 'bot-b', name: '值班助手' },
  ] as unknown as BotRecord[]
  const botsById = new Map(bots.map((b) => [b.id, b]))

  const sessions: DreamSession[] = [
    makeDream({
      sessionId: 'sess-a-s2',
      botId: 'bot-a',
      botName: '研发助手',
      dateKey: '2026-12-01',
      lastActivityMs: Date.parse('2026-12-01T03:30:00+08:00'),
      memoryStats: { created: 4, updated: 1, superseded: 2, archived: 0, verified: 8 },
      proactiveStats: {
        batchesRun: 2,
        backlogRemaining: 0,
        remindersCreated: 1,
        worktreesCreated: 0,
        deepConsolidated: true,
        openLoopsAudited: true,
        stageSessions: [
          { stage: 'ingest', label: '阶段一 · 增量提炼 1/2', sessionId: 'sess-a-s1-1', durationMs: 120_000 },
          { stage: 'ingest', label: '阶段一 · 增量提炼 2/2', sessionId: 'sess-a-s1-2', durationMs: 90_000 },
          { stage: 'deep_consolidate', label: '阶段二 · 深度睡眠', sessionId: 'sess-a-s2', durationMs: 180_000 },
          { stage: 'proactive_audit', label: '阶段三 · 前瞻盘点', sessionId: 'sess-a-s3', durationMs: 150_000 },
        ],
      },
    }),
    makeDream({
      sessionId: 'sess-b-s2',
      botId: 'bot-b',
      botName: '值班助手',
      dateKey: '2026-12-01',
      lastActivityMs: Date.parse('2026-12-01T03:10:00+08:00'),
      proactiveStats: {
        batchesRun: 1,
        backlogRemaining: 0,
        remindersCreated: 0,
        worktreesCreated: 1,
        deepConsolidated: true,
        openLoopsAudited: true,
        stageSessions: [
          { stage: 'ingest', label: '阶段一 · 增量提炼', sessionId: 'sess-b-s1', durationMs: 45_000 },
          { stage: 'deep_consolidate', label: '阶段二 · 深度睡眠', sessionId: 'sess-b-s2', durationMs: 60_000 },
        ],
      },
    }),
    makeDream({
      sessionId: 'sess-a-legacy',
      botId: 'bot-a',
      botName: '研发助手',
      dateKey: '2026-11-30',
      outcome: 'no_change',
      lastActivityMs: Date.parse('2026-11-30T03:10:00+08:00'),
      durationMs: 240_000,
    }),
  ]

  it('groups multi-stage Dreaming runs by date descending and clusters per agent within each date', () => {
    const groups = buildDreamingDateGroups(sessions, botsById)
    expect(groups.map((g) => g.dateKey)).toEqual(['2026-12-01', '2026-11-30'])
    expect(groups[0]).toMatchObject({
      dateKey: '2026-12-01',
      runCount: 2,
      botCount: 2,
      stageCount: 6,
    })
    expect(groups[0]?.botClusters.map((c) => ({ botId: c.botId, stages: c.stageCount }))).toEqual([
      { botId: 'bot-a', stages: 4 },
      { botId: 'bot-b', stages: 2 },
    ])
    expect(groups[1]).toMatchObject({
      dateKey: '2026-11-30',
      runCount: 1,
      botCount: 1,
      stageCount: 1,
    })
  })

  it('resolves explicit stage sessions in execution order and falls back cleanly for legacy single-session runs', () => {
    const stages = resolveDreamStages(sessions[0]!)
    expect(stages.map((s) => ({ label: s.shortLabel, id: s.sessionId, primary: s.isPrimary }))).toEqual([
      { label: '阶段一 1/2', id: 'sess-a-s1-1', primary: false },
      { label: '阶段一 2/2', id: 'sess-a-s1-2', primary: false },
      { label: '阶段二 · 验真', id: 'sess-a-s2', primary: true },
      { label: '阶段三 · 盘点', id: 'sess-a-s3', primary: false },
    ])

    const legacy = resolveDreamStages(sessions[2]!)
    expect(legacy).toEqual([
      {
        stage: 'deep_consolidate',
        label: '记忆整理会话',
        shortLabel: '记忆整理',
        sessionId: 'sess-a-legacy',
        durationMs: 240_000,
        isPrimary: true,
      },
    ])
    expect(formatCompactStageLabel('阶段一 · 增量提炼', 'ingest')).toBe('阶段一 · 提炼')
  })

  it('computes bot facets, date facets, relative date headings, output badges, and search filtering', () => {
    const botFacets = collectDreamingBotFacets(sessions, bots)
    expect(botFacets.map((f) => ({ id: f.botId, count: f.runCount }))).toEqual([
      { id: 'bot-a', count: 2 },
      { id: 'bot-b', count: 1 },
    ])

    const dateFacets = collectDreamingDateFacets(sessions)
    expect(dateFacets).toEqual([
      { dateKey: '2026-12-01', runCount: 2, stageCount: 6 },
      { dateKey: '2026-11-30', runCount: 1, stageCount: 1 },
    ])

    const refNow = new Date(2026, 11, 1, 12, 0, 0)
    expect(formatDreamDateHeading('2026-12-01', refNow)).toEqual({ primary: '2026-12-01', relative: '今天' })
    expect(formatDreamDateHeading('2026-11-30', refNow)).toEqual({ primary: '2026-11-30', relative: '昨天' })
    expect(formatDreamDateHeading('2026-11-28', refNow)).toEqual({ primary: '2026-11-28' })

    expect(buildDreamOutputBadges(sessions[0]!)).toEqual([
      { tone: 'success', text: '新增 4 · 更新 1 · 纠偏 2 · 核验 8' },
      { tone: 'info', text: '提醒 +1' },
    ])
    expect(buildDreamOutputBadges(sessions[2]!)).toEqual([{ tone: 'neutral', text: '无新增变更' }])

    expect(filterDreamSessions(sessions, { botId: 'bot-a', botsById }).map((s) => s.sessionId)).toEqual([
      'sess-a-s2',
      'sess-a-legacy',
    ])
    expect(
      filterDreamSessions(sessions, { botId: '', dateKey: '2026-12-01', query: '前瞻盘点', botsById }).map(
        (s) => s.sessionId,
      ),
    ).toEqual(['sess-a-s2'])
    expect(
      resolveDreamDateKey({ dateKey: '', createdAtMs: new Date(2026, 10, 29, 3, 0).getTime(), lastActivityMs: 0 }),
    ).toBe('2026-11-29')
  })

  it('groups consecutive trajectory steps and extracts readable tool previews and compact tokens', () => {
    const items: SessionPreviewItem[] = [
      { id: 'u1', kind: 'user', timeMs: 1000, text: '开始整理' },
      { id: 'a1', kind: 'assistant', timeMs: 1100, reasoning: '先检查内存镜像' },
      {
        id: 't1',
        kind: 'tool',
        timeMs: 1200,
        tool: { callId: 'c1', name: 'read_file', arguments: '{"Path":"/Users/demo/MEMORY.md"}' },
      },
      {
        id: 't2',
        kind: 'tool',
        timeMs: 1300,
        tool: { callId: 'c2', name: 'run_command', arguments: '{"cmd":"workmate memory verify mem-1"}', isError: true },
      },
      { id: 'a2', kind: 'assistant', timeMs: 2000, text: '已完成整理。' },
    ]

    const blocks = groupPreviewTimeline(items)
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'trajectory', 'assistant'])
    const traj = blocks[1]
    expect(traj?.kind === 'trajectory' && {
      toolCount: traj.toolCount,
      errorCount: traj.errorCount,
      reasoningCount: traj.reasoningCount,
    }).toEqual({ toolCount: 2, errorCount: 1, reasoningCount: 1 })

    expect(summarizeToolCallPreview(items[2]!.tool!)).toBe('/Users/demo/MEMORY.md')
    expect(summarizeToolCallPreview(items[3]!.tool!)).toBe('workmate memory verify mem-1')
    expect(formatCompactTokens(850)).toBe('850')
    expect(formatCompactTokens(42_600)).toBe('42.6k')
    expect(formatCompactTokens(1_500_000)).toBe('1.5M')
  })

  it('computes wider default drawer widths, clamps drag resizing, and persists width overrides', () => {
    expect(computeDefaultDrawerWidth(1440)).toBe(864)
    expect(computeDefaultDrawerWidth(1760)).toBe(980)
    expect(computeDefaultDrawerWidth(1100)).toBe(680)
    expect(computeDefaultDrawerWidth(760)).toBe(680)
    expect(computeDefaultDrawerWidth(540)).toBe(492)

    expect(clampDrawerWidth(300, 1440)).toBe(460)
    expect(clampDrawerWidth(2000, 1440)).toBe(1320)
    expect(clampDrawerWidth(1100, 1000)).toBe(952)

    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    }
    expect(readPersistedDrawerWidth(1440, fakeStorage)).toBeNull()
    writePersistedDrawerWidth(1040, fakeStorage)
    expect(store.get(DRAWER_WIDTH_STORAGE_KEY)).toBe('1040')
    expect(readPersistedDrawerWidth(1440, fakeStorage)).toBe(1040)
    expect(readPersistedDrawerWidth(900, fakeStorage)).toBe(852)
    writePersistedDrawerWidth(null, fakeStorage)
    expect(readPersistedDrawerWidth(1440, fakeStorage)).toBeNull()
  })

  it('extracts clean input excerpts without raw XML/Markdown and parses shell tool commands', () => {
    expect(
      extractCleanInputExcerpt(
        '<system_reminder>\n<dream_job stage="deep_consolidate">\n## **Auto-Dream 阶段二**：核查 `MEMORY.md` 变更\n',
      ),
    ).toBe('Auto-Dream 阶段二：核查 MEMORY.md 变更')

    expect(
      extractShellCommandFromTool({
        callId: 'c1',
        name: 'run_command',
        arguments: JSON.stringify({ CommandLine: 'git status --short', cwd: '/Users/demo/repo' }),
      }),
    ).toEqual({ command: 'git status --short', cwd: '/Users/demo/repo' })

    expect(
      extractShellCommandFromTool({
        callId: 'c2',
        name: 'read_file',
        arguments: JSON.stringify({ Path: '/Users/demo/README.md' }),
      }),
    ).toBeNull()

    expect(unwrapShellToolOutput(JSON.stringify({ output: 'line 1\nline 2\n' }))).toBe('line 1\nline 2')
    expect(unwrapShellToolOutput(JSON.stringify({ stdout: 'ok', stderr: 'warn' }))).toBe('ok\nwarn')
    expect(unwrapShellToolOutput('plain stdout')).toBe('plain stdout')
  })

  it('surfaces skipped stages with warning badges and searchable reasons without inflating stageCount', () => {
    const cutoffRun = makeDream({
      sessionId: 'sess-cutoff-s2',
      botId: 'bot-a',
      botName: '研发助手',
      dateKey: '2026-12-05',
      durationMs: 51 * 60_000,
      memoryStats: { created: 2, updated: 0, superseded: 1, archived: 0, verified: 5 },
      proactiveStats: {
        batchesRun: 3,
        backlogRemaining: 0,
        remindersCreated: 0,
        worktreesCreated: 0,
        deepConsolidated: true,
        openLoopsAudited: false,
        maxDurationMinutes: 45,
        stageSessions: [
          { stage: 'ingest', label: '阶段一 · 增量提炼', sessionId: 'sess-c-s1', durationMs: 19 * 60_000 },
          { stage: 'deep_consolidate', label: '阶段二 · 深度睡眠', sessionId: 'sess-cutoff-s2', durationMs: 32 * 60_000 },
        ],
        skippedStages: [
          {
            stage: 'proactive_audit',
            label: '阶段三 · 前瞻盘点',
            reason: 'duration_budget',
            detail: '已达总时长上限 45m（已用 51m），跳过前瞻盘点',
          },
        ],
      },
    })

    expect(resolveDreamSkippedStages(cutoffRun)).toHaveLength(1)
    expect(resolveDreamSkippedStages(sessions[0]!)).toEqual([])
    expect(resolveDreamStages(cutoffRun)).toHaveLength(2)
    expect(collectDreamingDateFacets([cutoffRun])).toEqual([
      { dateKey: '2026-12-05', runCount: 1, stageCount: 2 },
    ])

    const badges = buildDreamOutputBadges(cutoffRun)
    expect(badges).toContainEqual({ tone: 'warning', text: '跳过阶段三' })
    expect(formatDreamSkippedBadgeText([{ stage: 'deep_consolidate' }])).toBe('跳过阶段二')
    expect(formatDreamSkippedBadgeText([{ stage: 'ingest' }])).toBe('阶段一未排空')
    expect(
      formatDreamSkippedBadgeText([{ stage: 'deep_consolidate' }, { stage: 'proactive_audit' }]),
    ).toBe('跳过 2 个阶段')

    expect(filterDreamSessions([cutoffRun, sessions[0]!], { botId: '', query: '45m' })).toEqual([
      cutoffRun,
    ])
    expect(filterDreamSessions([cutoffRun, sessions[0]!], { botId: '', query: '跳过前瞻盘点' })).toEqual([
      cutoffRun,
    ])

    // Timeline interleaves skipped stages in logical stage order (ingest -> deep -> proactive)
    const interleaved = buildDreamTimelineRows(
      [
        { stage: 'ingest', label: '阶段一 1/2', shortLabel: '阶段一 1/2', sessionId: 's1', durationMs: 60_000, isPrimary: false },
        { stage: 'proactive_audit', label: '阶段三 · 前瞻盘点', shortLabel: '阶段三 · 盘点', sessionId: 's3', durationMs: 30_000, isPrimary: true },
      ],
      [
        { stage: 'ingest', label: '阶段一（剩余 1 批）', reason: 'reserved_for_next_stage', detail: '延后' },
        { stage: 'deep_consolidate', label: '阶段二 · 深度睡眠', reason: 'reserved_for_next_stage', detail: '预留' },
      ],
    )
    expect(
      interleaved.map((r) => (r.kind === 'executed' ? `exec:${r.stage.stage}` : `skip:${r.skipped.stage}`)),
    ).toEqual([
      'exec:ingest',
      'skip:ingest',
      'skip:deep_consolidate',
      'exec:proactive_audit',
    ])
  })

  it('classifies manually cancelled runs with neutral semantics and hides synthetic dead-link stages', () => {
    const cancelledNoSession = makeDream({
      sessionId: `${DREAM_NO_SESSION_PREFIX}run-1`,
      botId: 'bot-a',
      botName: '研发助手',
      status: 'failed',
      outcome: 'failed',
      summary: '已手动取消',
      processedCount: 0,
      durationMs: 120,
    })
    const cancelledAltText = makeDream({
      sessionId: 'session-real-mid-stage1',
      botId: 'bot-a',
      botName: '研发助手',
      status: 'failed',
      outcome: 'failed',
      summary: '整理已取消',
      processedCount: 0,
      durationMs: 1200,
    })
    const realFailureNoSession = makeDream({
      sessionId: `${DREAM_NO_SESSION_PREFIX}launch-err`,
      botId: 'bot-b',
      botName: '值班助手',
      status: 'failed',
      outcome: 'failed',
      summary: 'missing runtime credentials',
      processedCount: 0,
      durationMs: 80,
    })

    expect(isCancelledDreamSession(cancelledNoSession)).toBe(true)
    expect(isCancelledDreamSession(cancelledAltText)).toBe(true)
    expect(isCancelledDreamSession(realFailureNoSession)).toBe(false)
    expect(isCancelledDreamSession({ status: 'succeeded', summary: '已手动取消' })).toBe(false)

    expect(buildDreamOutputBadges(cancelledNoSession)).toEqual([{ tone: 'neutral', text: '已取消' }])
    expect(buildDreamOutputBadges(cancelledAltText)).toEqual([{ tone: 'neutral', text: '已取消' }])
    expect(buildDreamOutputBadges(realFailureNoSession)).toEqual([{ tone: 'danger', text: '失败' }])

    expect(isSyntheticDreamRecordId(cancelledNoSession.sessionId)).toBe(true)
    expect(isSyntheticDreamRecordId(cancelledAltText.sessionId)).toBe(false)
    expect(isSyntheticDreamRecordId(undefined)).toBe(false)

    // Synthetic no-session runs without real stageSessions MUST NOT emit a fake clickable stage row
    expect(resolveDreamStages(cancelledNoSession)).toEqual([])
    expect(resolveDreamStages(realFailureNoSession)).toEqual([])
    // Real session fallback still works when a real Stage Session existed before cancellation
    expect(resolveDreamStages(cancelledAltText)).toHaveLength(1)
    expect(resolveDreamStages(cancelledAltText)[0]?.sessionId).toBe('session-real-mid-stage1')

    const groups = buildDreamingDateGroups([cancelledNoSession], botsById)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ runCount: 1, stageCount: 0 })
  })
})
