import { afterEach, describe, expect, it } from 'vitest'
import {
  clearSessionPreviewCacheForTests,
  getCachedSessionPreview,
  setCachedSessionPreview,
} from '../src/components/session-preview-cache.js'
import type {
  CollabTaskDetail,
  CollabTaskSummary,
  SessionPreviewPayload,
} from '../src/types.js'
import {
  buildCollabTaskTimeline,
  chunkSessionIds,
  collectUniqueTaskAvatars,
  filterCollabTaskList,
  filterCollabTimelineEntries,
  resolveCollabTaskKeyFromEvent,
} from '../src/views/collab-task-timeline-model.js'

afterEach(() => {
  clearSessionPreviewCacheForTests()
})

function makePreview(
  sessionId: string,
  items: SessionPreviewPayload['items'],
  opts: Partial<SessionPreviewPayload> = {},
): SessionPreviewPayload {
  return {
    sessionId,
    found: true,
    live: false,
    totalEvents: items.length,
    truncated: false,
    stats: {
      turns: 1,
      toolCalls: items.filter((i) => i.kind === 'tool').length,
      toolErrors: 0,
      totalTokens: 1200,
    },
    items,
    ...opts,
  }
}

function makeBaseDetail(overrides: Partial<CollabTaskDetail> = {}): CollabTaskDetail {
  return {
    taskKey: 'oc_squad:omt_task_1',
    chatId: 'oc_squad',
    taskAnchor: 'omt_task_1',
    threadId: 'omt_task_1',
    chatName: '核心研发群',
    teamId: 'team-dev',
    teamName: '核心交付小队',
    title: '协作任务聚合前端实现',
    status: 'active',
    runningBotNames: [],
    firstTurnAtMs: 100_000,
    lastActivityMs: 220_000,
    execDurationMs: 42_000,
    wallSpanMs: 120_000,
    handoffCount: 2,
    askCount: 1,
    totalTokens: 5400,
    toolCalls: 4,
    hasError: false,
    participants: [
      {
        botId: 'bot-lead',
        botName: '新月',
        roleName: 'Leader',
        roleKind: 'member',
        sessionScope: 'thread',
        sessionId: 'sess-lead',
        agentPreset: 'agy',
        firstTurnAtMs: 100_000,
        lastActivityMs: 220_000,
        live: false,
        totalTokens: 2000,
        toolCalls: 1,
        execDurationMs: 10_000,
      },
      {
        botId: 'bot-builder',
        botName: '恒月',
        roleName: 'Builder',
        roleKind: 'member',
        sessionScope: 'thread',
        sessionId: 'sess-builder',
        agentPreset: 'codex',
        firstTurnAtMs: 130_000,
        lastActivityMs: 185_000,
        live: false,
        totalTokens: 3000,
        toolCalls: 3,
        execDurationMs: 28_000,
      },
      {
        botId: 'bot-research',
        botName: '虹月',
        roleName: 'Researcher',
        roleKind: 'peer_ask',
        sessionScope: 'per_message',
        sessionId: 'sess-ask-1',
        parentSessionId: 'sess-builder',
        agentPreset: 'claude',
        firstTurnAtMs: 145_000,
        lastActivityMs: 152_000,
        archivedAtMs: 152_000,
        live: false,
        totalTokens: 400,
        toolCalls: 0,
        execDurationMs: 7_000,
      },
    ],
    collabEvents: [
      {
        id: 'ev-h1',
        kind: 'handoff',
        mode: 'local',
        chatId: 'oc_squad',
        threadAnchor: 'omt_task_1',
        threadId: 'omt_task_1',
        fromBotId: 'bot-lead',
        fromBotName: '新月',
        fromSessionId: 'sess-lead',
        toBotId: 'bot-builder',
        toBotName: '恒月',
        toSessionId: 'sess-builder',
        hopCount: 1,
        maxHops: 6,
        status: 'ok',
        summary: '启动 PR 2 前端开发',
        artifacts: [{ kind: 'context_file', value: '.workmate/tmp/spec.md', label: 'PR2规格' }],
        createdAtMs: 120_000,
      },
      {
        id: 'ev-ask1',
        kind: 'ask',
        mode: 'local',
        chatId: 'oc_squad',
        threadAnchor: 'omt_task_1',
        threadId: 'omt_task_1',
        fromBotId: 'bot-builder',
        fromBotName: '恒月',
        fromSessionId: 'sess-builder',
        toBotId: 'bot-research',
        toBotName: '虹月',
        toSessionId: 'sess-ask-1',
        durationMs: 7_000,
        status: 'ok',
        summary: '核查时间线排序边界',
        createdAtMs: 152_000,
      },
      {
        id: 'ev-h2',
        kind: 'handoff',
        mode: 'feishu',
        chatId: 'oc_squad',
        threadAnchor: 'omt_task_1',
        threadId: 'omt_task_1',
        fromBotId: 'bot-builder',
        fromBotName: '恒月',
        fromSessionId: 'sess-builder',
        toOpenId: 'ou_remote_verifier',
        toBotName: '跨机验收伙伴',
        hopCount: 2,
        maxHops: 6,
        status: 'ok',
        summary: '已提交 PR，请跨机验收',
        artifacts: [{ kind: 'pr', value: 'https://github.com/example/workmate/pull/130' }],
        createdAtMs: 190_000,
      },
    ],
    activeAsks: [],
    ...overrides,
  }
}

describe('collab-task-timeline-model & shared preview cache', () => {
  it('merges multi-member turns, weaves handoff & degraded cross-host nodes, and nests peer ask via shell command + time window', () => {
    const detail = makeBaseDetail()
    const previews: Record<string, SessionPreviewPayload> = {
      'sess-lead': makePreview('sess-lead', [
        { id: 'u1', kind: 'user', timeMs: 100_000, text: '拆解 PR 2 任务' },
        {
          id: 'a1',
          kind: 'assistant',
          timeMs: 120_000,
          text: '已写好规格并交棒恒月',
          usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
        },
        { id: 'u2', kind: 'user', timeMs: 205_000, text: '收口汇总' },
        {
          id: 'a2',
          kind: 'assistant',
          timeMs: 220_000,
          text: 'PR 2 验收通过',
          usage: { inputTokens: 600, outputTokens: 400, totalTokens: 1000 },
        },
      ]),
      'sess-builder': makePreview('sess-builder', [
        { id: 'bu1', kind: 'user', timeMs: 130_000, text: '启动 PR 2 前端开发' },
        {
          id: 'bt1',
          kind: 'tool',
          timeMs: 144_500,
          tool: {
            callId: 'c1',
            name: 'run_command',
            arguments: JSON.stringify({
              command: 'workmate peer ask --to "虹月" --question "核查时间线排序边界"',
            }),
            result: '{"answer":"已核查"}',
          },
        },
        {
          id: 'ba1',
          kind: 'assistant',
          timeMs: 185_000,
          text: 'PR 2 已实现并通过全部测试',
          usage: { inputTokens: 2200, outputTokens: 800, totalTokens: 3000 },
        },
      ]),
      'sess-ask-1': makePreview('sess-ask-1', [
        { id: 'au1', kind: 'user', timeMs: 145_000, text: '核查时间线排序边界' },
        { id: 'aa1', kind: 'assistant', timeMs: 152_000, text: '按时间与因果稳定排序即可。' },
      ]),
    }

    const model = buildCollabTaskTimeline(detail, previews)

    // Expect chronological order: Lead Turn 1 -> Handoff 1 -> Builder Turn 1 (with nested ask!) -> Cross-host Handoff 2 -> Lead Turn 2
    expect(model.entries.map((e) => e.id)).toEqual([
      'turn:sess-lead:1',
      'event:ev-h1',
      'turn:sess-builder:1',
      'event:ev-h2',
      'turn:sess-lead:2',
    ])
    expect(model.hasTrajectory).toBe(true)

    // Verify nested peer ask attached to Builder Turn 1 and NOT duplicated at top level
    const builderTurn = model.entries[2]
    expect(builderTurn?.kind).toBe('turn')
    if (builderTurn?.kind === 'turn') {
      expect(builderTurn.nestedAsks).toHaveLength(1)
      expect(builderTurn.nestedAsks[0]).toMatchObject({
        id: 'ask:ev-ask1',
        toBotName: '虹月',
        sessionId: 'sess-ask-1',
        durationMs: 7_000,
      })
      expect(builderTurn.nestedAsks[0]?.preview?.items).toHaveLength(2)
    }

    // Verify local handoff vs cross-host degraded node
    const h1 = model.entries[1]
    const h2 = model.entries[3]
    expect(h1?.kind === 'event' && h1.isCrossHostDegraded).toBe(false)
    expect(h2?.kind === 'event' && h2.isCrossHostDegraded).toBe(true)
    if (h2?.kind === 'event') {
      expect(h2.toName).toBe('跨机验收伙伴')
      expect(h2.event.artifacts?.[0]?.kind).toBe('pr')
    }

    // Verify member facets & local member filtering
    expect(model.memberFacets.map((m) => m.botId)).toEqual(['bot-lead', 'bot-builder', 'bot-research'])
    expect(model.memberFacets.find((m) => m.botId === 'bot-lead')?.turnCount).toBe(2)
    expect(model.memberFacets.find((m) => m.botId === 'bot-research')?.askCount).toBe(1)

    // Filtering by bot-research shows Builder's turn (which hosts its nested ask)
    const researchOnly = filterCollabTimelineEntries(model.entries, 'bot-research')
    expect(researchOnly.map((e) => e.id)).toEqual(['turn:sess-builder:1'])

    // Filtering by bot-lead keeps Lead turns + Handoff 1
    const leadOnly = filterCollabTimelineEntries(model.entries, 'bot-lead')
    expect(leadOnly.map((e) => e.id)).toEqual([
      'turn:sess-lead:1',
      'event:ev-h1',
      'turn:sess-lead:2',
    ])
  })

  it('keeps orphan peer ask and in-flight activeAsks cleanly without dropping records', () => {
    const detail = makeBaseDetail({
      participants: [
        {
          botId: 'bot-lead',
          botName: '新月',
          roleKind: 'member',
          sessionScope: 'thread',
          sessionId: 'sess-lead',
          agentPreset: 'agy',
          firstTurnAtMs: 100_000,
          lastActivityMs: 120_000,
          live: true,
          totalTokens: 500,
          toolCalls: 0,
          execDurationMs: 5_000,
        },
      ],
      collabEvents: [
        {
          id: 'ev-orphan-ask',
          kind: 'ask',
          mode: 'local',
          chatId: 'oc_squad',
          threadAnchor: 'omt_task_1',
          fromBotId: 'bot-deleted',
          fromBotName: '旧伙伴',
          fromSessionId: 'sess-missing',
          toBotId: 'bot-research',
          toBotName: '虹月',
          durationMs: 2_000,
          status: 'timeout',
          summary: '历史超时问询',
          createdAtMs: 105_000,
        },
      ],
      activeAsks: [
        {
          askId: 'ask-live-1',
          fromBotId: 'bot-lead',
          toBotId: 'bot-research',
          toBotName: '虹月',
          chatId: 'oc_squad',
          threadAnchor: 'omt_task_1',
          parentSessionId: 'sess-lead',
          ephemeralSessionId: 'sess-ask-live',
          depth: 1,
          startedAtMs: 112_000,
          elapsedMs: 4_500,
          questionPreview: '实时查核数据库索引',
        },
      ],
    })

    const previews: Record<string, SessionPreviewPayload> = {
      'sess-lead': makePreview(
        'sess-lead',
        [
          { id: 'u1', kind: 'user', timeMs: 100_000, text: '核查索引' },
          { id: 'a1', kind: 'assistant', timeMs: 118_000, reasoning: '正在问询虹月…' },
        ],
        { live: true },
      ),
    }

    const model = buildCollabTaskTimeline(detail, previews)
    // Orphan ask preserved at top level
    expect(model.entries.some((e) => e.kind === 'ask' && e.id === 'ask:ev-orphan-ask')).toBe(true)
    // Active ask mounted onto Lead's running turn
    const leadTurn = model.entries.find((e) => e.kind === 'turn' && e.sessionId === 'sess-lead')
    expect(leadTurn?.kind).toBe('turn')
    if (leadTurn?.kind === 'turn') {
      expect(leadTurn.nestedAsks).toHaveLength(1)
      expect(leadTurn.nestedAsks[0]).toMatchObject({
        id: 'active-ask:ask-live-1',
        status: 'running',
        live: true,
        summary: '实时查核数据库索引',
      })
    }
  })

  it('clips sessionScope=chat turns to the task activity window and falls back to latest turn if all fall outside', () => {
    const detail = makeBaseDetail({
      participants: [
        {
          botId: 'bot-chat',
          botName: '全群助手',
          roleKind: 'member',
          sessionScope: 'chat',
          sessionId: 'sess-chat-shared',
          agentPreset: 'agy',
          firstTurnAtMs: 500_000,
          lastActivityMs: 530_000,
          live: false,
          totalTokens: 900,
          toolCalls: 0,
          execDurationMs: 4_000,
        },
      ],
      collabEvents: [],
    })

    const chatPreview = makePreview('sess-chat-shared', [
      { id: 'old-u', kind: 'user', timeMs: 100_000, text: '昨天的话题' },
      { id: 'old-a', kind: 'assistant', timeMs: 105_000, text: '昨天回复' },
      { id: 'cur-u', kind: 'user', timeMs: 502_000, text: '当前协作话题' },
      { id: 'cur-a', kind: 'assistant', timeMs: 525_000, text: '当前回复' },
      { id: 'next-u', kind: 'user', timeMs: 900_000, text: '未来其他话题' },
      { id: 'next-a', kind: 'assistant', timeMs: 910_000, text: '未来回复' },
    ])

    const model = buildCollabTaskTimeline(detail, { 'sess-chat-shared': chatPreview })
    expect(model.chatScopeTrimmedCount).toBe(2)
    expect(model.entries).toHaveLength(1)
    expect(model.entries[0]?.kind === 'turn' && model.entries[0].userBlock?.item.text).toBe(
      '当前协作话题',
    )
    expect(model.entries[0]?.kind === 'turn' && model.entries[0].chatScopeWindowFallback).toBeUndefined()

    // Fallback when zero turns fall inside the window -> retain latest 1 turn with flag
    const outOfWindowDetail = makeBaseDetail({
      participants: [
        {
          ...detail.participants[0]!,
          firstTurnAtMs: 2_000_000,
          lastActivityMs: 2_010_000,
        },
      ],
      collabEvents: [],
    })
    const fallbackModel = buildCollabTaskTimeline(outOfWindowDetail, {
      'sess-chat-shared': chatPreview,
    })
    expect(fallbackModel.entries).toHaveLength(1)
    const kept = fallbackModel.entries[0]
    expect(kept?.kind === 'turn' && kept.userBlock?.item.text).toBe('未来其他话题')
    expect(kept?.kind === 'turn' && kept.chatScopeWindowFallback).toBe(true)
  })

  it('filters collab task list by bot scope without stripping teammates, resolves event task keys, chunks batches, and enforces LRU preview cache', () => {
    const t1: CollabTaskSummary = makeBaseDetail()
    const t2: CollabTaskSummary = {
      ...makeBaseDetail(),
      taskKey: 'oc_other:omt_2',
      chatId: 'oc_other',
      chatName: '产品设计群',
      teamId: 'team-design',
      teamName: '设计小队',
      title: '交互评审',
      participants: [
        {
          ...t1.participants[0]!,
          botId: 'bot-design',
          botName: '设计助手',
        },
      ],
    }

    // Bot scope filter preserves full teammate list on returned tasks
    const forBuilder = filterCollabTaskList([t1, t2], { botId: 'bot-builder' })
    expect(forBuilder).toHaveLength(1)
    expect(forBuilder[0]?.participants).toHaveLength(3)

    // Team scope & search query
    expect(filterCollabTaskList([t1, t2], { teamId: 'team-design' }).map((t) => t.taskKey)).toEqual([
      'oc_other:omt_2',
    ])
    expect(filterCollabTaskList([t1, t2], { query: '虹月' }).map((t) => t.taskKey)).toEqual([
      'oc_squad:omt_task_1',
    ])

    // Avatar deduplication
    const dupParticipants = [...t1.participants, { ...t1.participants[0]!, sessionId: 'sess-lead-2' }]
    expect(collectUniqueTaskAvatars(dupParticipants).map((a) => a.botId)).toEqual([
      'bot-lead',
      'bot-builder',
      'bot-research',
    ])

    // Event taskKey resolution excludes non-task fallback anchors
    expect(
      resolveCollabTaskKeyFromEvent({ chatId: 'oc_1', threadId: 'omt_9', threadAnchor: 'om_1' }),
    ).toBe('oc_1:omt_9')
    expect(resolveCollabTaskKeyFromEvent({ chatId: 'oc_1', threadAnchor: 'om_1' })).toBe('oc_1:om_1')
    expect(resolveCollabTaskKeyFromEvent({ chatId: 'oc_1', threadAnchor: 'chat' })).toBeUndefined()
    expect(resolveCollabTaskKeyFromEvent({ chatId: 'oc_1', threadAnchor: 'p2p' })).toBeUndefined()
    expect(
      resolveCollabTaskKeyFromEvent({ chatId: 'oc_1', threadAnchor: 'schedule:s1' }),
    ).toBeUndefined()

    // Batch chunking dedupes and splits at 12
    const ids = Array.from({ length: 15 }, (_, i) => `s-${i}`)
    const chunks = chunkSessionIds([...ids, 's-0', 's-1', '  '])
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toHaveLength(12)
    expect(chunks[1]).toHaveLength(3)

    // Shared preview cache: caches finished previews, skips live ones, enforces 32-entry LRU cap
    setCachedSessionPreview('live-1', makePreview('live-1', [], { live: true }))
    expect(getCachedSessionPreview('live-1')).toBeUndefined()

    for (let i = 0; i < 35; i += 1) {
      setCachedSessionPreview(`done-${i}`, makePreview(`done-${i}`, []))
    }
    expect(getCachedSessionPreview('done-0')).toBeUndefined()
    expect(getCachedSessionPreview('done-2')).toBeUndefined()
    expect(getCachedSessionPreview('done-3')?.sessionId).toBe('done-3')
    expect(getCachedSessionPreview('done-34')?.sessionId).toBe('done-34')
  })
})
