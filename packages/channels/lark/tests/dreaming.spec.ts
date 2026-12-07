import { describe, expect, it } from 'vitest'
import {
  BotDreamingConfigSchema,
  DEFAULT_BOT_DREAMING_CONFIG,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  LarkDreamProactiveStatsSchema,
  MAX_DREAMING_MAX_DURATION_MINUTES,
  MEMORY_MARKDOWN_MAX_CHARS,
  MIN_DREAMING_MAX_DURATION_MINUTES,
  composeDreamDeepConsolidationPrompt,
  composeDreamExecutionPrompt,
  composeDreamProactivePrompt,
  computeDreamStageBudgetPlan,
  extractLarkContextMeta,
  extractMemoryFileRefs,
  findSimilarMemoryPairs,
  formatDreamSkippedBadge,
  isFilesystemRootPath,
  listWorkspaceAncestorPaths,
  matchMemoriesToRepoDiffs,
  matchWorkspaceScope,
  renderMemoryAuditReport,
  renderMemoryMarkdownProjection,
  truncateSessionTranscriptHeadTail,
  type LarkMemoryEntry,
  type RepoRemoteDiffSnapshot,
} from '../src/index.js'

describe('Auto-Dream v2 protocol helpers & defaults', () => {
  it('uses updated overnight defaults (03:00, 5000 chars, all sessions, cap 5 reminders, soft limit 100, quiet hours on)', () => {
    const dream = BotDreamingConfigSchema.parse({})
    expect(dream).toMatchObject({
      enabled: false,
      scheduleTime: '03:00',
      minNewSessions: 2,
      maxSessionsPerRun: 0,
      maxCharsPerSession: 5000,
      maxRemindersPerRun: 5,
      maxDurationMinutes: 45,
      deepConsolidation: true,
      memorySoftLimit: 100,
      model: '',
      reasoningEffort: '',
      cleanupAndCorrect: true,
    })
    expect(DEFAULT_BOT_DREAMING_CONFIG.scheduleTime).toBe('03:00')
    expect(DEFAULT_BOT_DREAMING_CONFIG.maxCharsPerSession).toBe(5000)
    expect(DEFAULT_BOT_DREAMING_CONFIG.maxSessionsPerRun).toBe(0)
    expect(DEFAULT_BOT_DREAMING_CONFIG.maxRemindersPerRun).toBe(5)
    expect(DEFAULT_BOT_DREAMING_CONFIG.memorySoftLimit).toBe(100)
    expect(DEFAULT_BOT_PROACTIVE_CONFIG.reminderCreationMode).toBe('silent')
    expect(DEFAULT_BOT_PROACTIVE_CONFIG.quietHoursEnabled).toBe(true)
  })

  it('extracts speaker open_id, thread_id, and peer mentions from raw <lark_context> prompts', () => {
    const raw = [
      '<system_reminder>',
      '<lark_context bot_id="dev-bot" chat_type="group" chat_id="oc_team" chat_name="研发群" trigger="mention" message_id="om_msg_9" thread_id="om_root_1" sender_open_id="ou_alex" sender_name="林晓" sender_type="user">',
      '提及成员：陈明(open_id="ou_chen")、Sam(open_id="ou_sam")',
      '</lark_context>',
      '</system_reminder>',
      '<user_message>',
      '明天上午一起复核灰度监控',
      '</user_message>',
    ].join('\n')

    const meta = extractLarkContextMeta(raw)
    expect(meta).toMatchObject({
      chatType: 'group',
      chatId: 'oc_team',
      chatName: '研发群',
      messageId: 'om_msg_9',
      threadId: 'om_root_1',
      senderOpenId: 'ou_alex',
      senderName: '林晓',
      senderType: 'user',
    })
    expect(meta.peerMentions).toEqual([
      { openId: 'ou_chen', name: '陈明' },
      { openId: 'ou_sam', name: 'Sam' },
    ])
  })

  it('preserves both opening context and closing commitments under head+tail truncation', () => {
    const lines = [
      '- **User [林晓 | open_id=ou_alex]**: 开头核心背景：需要排查订单回调偶发超时',
      ...Array.from({ length: 18 }, (_, i) => `- **Agent**: 中间日志分析步骤 ${i + 1}：${'x'.repeat(260)}`),
      '- **User [林晓 | open_id=ou_alex]**: 结尾承诺：明天上午 10 点记得核查压测回滚开关是否已合入',
    ]

    const truncated = truncateSessionTranscriptHeadTail(lines, 1600)
    expect(truncated.length).toBeLessThanOrEqual(1700)
    expect(truncated).toContain('开头核心背景：需要排查订单回调偶发超时')
    expect(truncated).toContain('已省略中间')
    expect(truncated).toContain('结尾承诺：明天上午 10 点记得核查压测回滚开关是否已合入')
  })

  it('renders deterministic memory health audit highlighting stale entries, cold zero-recall memories, and tag clusters', () => {
    const nowMs = Date.UTC(2026, 10, 27, 3, 0, 0)
    const dayMs = 24 * 60 * 60_000
    const makeEntry = (patch: Partial<LarkMemoryEntry> & Pick<LarkMemoryEntry, 'id' | 'title'>): LarkMemoryEntry => ({
      botId: 'dev-bot',
      scope: 'bot',
      scopeId: '',
      type: 'project',
      content: '正文内容',
      tags: ['deploy'],
      confidence: 'high',
      pinned: false,
      status: 'active',
      createdAtMs: nowMs - 40 * dayMs,
      updatedAtMs: nowMs - 40 * dayMs,
      lastVerifiedAtMs: nowMs - 40 * dayMs,
      recallCount: 0,
      ...patch,
    })

    const report = renderMemoryAuditReport({
      botId: 'dev-bot',
      botName: '研发助手',
      nowMs,
      entries: [
        makeEntry({ id: 'mem-cold-1', title: '冷门构建脚本说明', tags: ['deploy', 'ci'] }),
        makeEntry({ id: 'mem-hot-2', title: '灰度回滚红线', tags: ['deploy'], recallCount: 8, lastVerifiedAtMs: nowMs - 20 * dayMs }),
        makeEntry({ id: 'mem-fresh-3', title: '最新发布窗口', tags: ['deploy'], recallCount: 2, lastVerifiedAtMs: nowMs - 2 * dayMs }),
      ],
    })

    expect(report).toContain('mem-cold-1')
    expect(report).toContain('冷记忆治理候选')
    expect(report).toContain('`#deploy`（3 条）')
    expect(report).toContain('mem-hot-2')
  })

  it('builds dedicated Stage 2 deep consolidation and Stage 3 proactive audit prompts', () => {
    const deep = composeDreamDeepConsolidationPrompt({
      botId: 'dev-bot',
      botName: '研发助手',
      workingDir: '/Users/demo/repo',
      currentDateIso: '2026-11-27',
      memoryMarkdownPath: '/Users/demo/.workmate/workmate/memory/dev-bot/MEMORY.md',
      memoryAuditPath: '/Users/demo/.workmate/workmate/dreaming/dev-bot/memory-audit.md',
      activeMemoryCount: 12,
      config: { ...DEFAULT_BOT_DREAMING_CONFIG, enabled: true },
    })
    expect(deep).toContain('stage="deep_consolidate"')
    expect(deep).toContain('memory-audit.md')
    expect(deep).toContain('程序性 SOP')

    const proactive = composeDreamProactivePrompt({
      botId: 'dev-bot',
      botName: '研发助手',
      workingDir: '/Users/demo/repo',
      currentDateIso: '2026-11-27',
      nextWorkdayMorningIso: '2026-11-27 09:30',
      openLoopsSnapshotPath: '/Users/demo/.workmate/workmate/dreaming/dev-bot/open-loops-snapshot.md',
      config: { ...DEFAULT_BOT_DREAMING_CONFIG, enabled: true, maxRemindersPerRun: 5 },
      proactive: { ...DEFAULT_BOT_PROACTIVE_CONFIG, remindersEnabled: true, autoCodeEnabled: true },
    })
    expect(proactive).toContain('stage="proactive_audit"')
    expect(proactive).toContain('max_reminders="5"')
    expect(proactive).toContain('2026-11-27 09:30')
    expect(proactive).toContain('open-loops-snapshot.md')
    expect(proactive).toContain('--reply-to')
    expect(proactive).toContain('worktree create')
    expect(proactive).toContain('workmate reminder update')
  })

  it('intersects remote repo diffs with memory file refs, finds TF-IDF similar pairs, flags soft-cap overflow, and renders compact MEMORY.md across all 4 types', () => {
    const nowMs = Date.UTC(2026, 10, 30, 3, 0, 0)
    const dayMs = 24 * 60 * 60_000
    const makeEntry = (
      patch: Partial<LarkMemoryEntry> & Pick<LarkMemoryEntry, 'id' | 'title'>,
    ): LarkMemoryEntry => ({
      botId: 'dev-bot',
      scope: 'bot',
      scopeId: '',
      type: 'feedback',
      content: '常规内容说明',
      tags: ['ops'],
      confidence: 'high',
      pinned: false,
      status: 'active',
      createdAtMs: nowMs - 10 * dayMs,
      updatedAtMs: nowMs - 10 * dayMs,
      lastVerifiedAtMs: nowMs - 10 * dayMs,
      recallCount: 0,
      ...patch,
    })

    const e1 = makeEntry({
      id: 'mem-rate-1',
      title: '订单限流器与重试退避策略',
      content: '详见 demo-service/src/cache/limiter.ts:42，单实例 QPS 限流超阈值需指数退避重试。',
      tags: ['rate-limit', 'retry', 'cache'],
      lastVerifiedAtMs: nowMs - 2 * dayMs,
    })
    const e2 = makeEntry({
      id: 'mem-rate-2',
      title: '单实例限流重试退避排障手册',
      content: '遇到单实例限流报错时检查 limiter.ts 退避窗口与重试上限配置，避免雪崩。',
      tags: ['rate-limit', 'retry', 'sop'],
      lastVerifiedAtMs: nowMs - 12 * dayMs,
    })
    const e3 = makeEntry({
      id: 'mem-cold-old',
      title: '历史临时迁移检查表',
      content: '旧版网关切换期间的临时手动核对清单。',
      type: 'project',
      tags: ['legacy'],
      lastVerifiedAtMs: nowMs - 25 * dayMs,
    })

    expect(extractMemoryFileRefs(e1)).toContain('demo-service/src/cache/limiter.ts')

    const repoDiffs: RepoRemoteDiffSnapshot[] = [
      {
        repoDir: '/Users/demo/demo-service',
        repoName: 'demo-service',
        remoteRef: 'origin/main',
        localHead: '111aaaa',
        remoteHead: '222bbbb',
        behindCount: 3,
        fetchStatus: 'ok',
        commits: [{ hash: '222bbbb', dateIso: '2026-11-29', subject: 'refactor(cache): tighten burst limiter' }],
        changedFiles: ['src/cache/limiter.ts', 'src/http/server.ts'],
      },
    ]

    const impacts = matchMemoriesToRepoDiffs([e1, e2, e3], repoDiffs)
    expect(impacts.map((m) => m.entry.id)).toContain('mem-rate-1')

    const pairs = findSimilarMemoryPairs([e1, e2, e3])
    expect(pairs.length).toBeGreaterThanOrEqual(1)
    expect([pairs[0]!.a.id, pairs[0]!.b.id].sort()).toEqual(['mem-rate-1', 'mem-rate-2'])

    const audit = renderMemoryAuditReport({
      botId: 'dev-bot',
      botName: '研发助手',
      entries: [e1, e2, e3],
      nowMs,
      memorySoftLimit: 2,
      repoDiffs,
    })
    expect(audit).toContain('超出软上限 1 条')
    expect(audit).toContain('git show origin/main:<路径>')
    expect(audit).toContain('命中存量记忆：`mem-rate-1`')
    expect(audit).toContain('淘汰/归档候选')
    expect(audit).toContain('零召回预警')
    expect(audit).toContain('TF-IDF Top-10')
    expect(audit).toContain('首轮注入黄金位')

    // Stage 1 stagedMode enforces incremental scope boundary; Stage 2 enforces remote verify & soft limit
    const stage1 = composeDreamExecutionPrompt({
      botId: 'dev-bot',
      botName: '研发助手',
      workingDir: '/Users/demo/demo-service',
      currentDateIso: '2026-11-30',
      transcriptDigestPath: '/Users/demo/.workmate/workmate/dreaming/dev-bot/recent-transcripts.md',
      memoryMarkdownPath: '/Users/demo/.workmate/workmate/memory/dev-bot/MEMORY.md',
      activeMemoryCount: 3,
      sessionCount: 4,
      config: { ...DEFAULT_BOT_DREAMING_CONFIG, enabled: true },
      stagedMode: true,
    })
    expect(stage1).toContain('边界约束（浅睡增量）')
    expect(stage1).toContain('瞬时现场数字')

    const stage2 = composeDreamDeepConsolidationPrompt({
      botId: 'dev-bot',
      botName: '研发助手',
      workingDir: '/Users/demo/demo-service',
      currentDateIso: '2026-11-30',
      memoryMarkdownPath: '/Users/demo/.workmate/workmate/memory/dev-bot/MEMORY.md',
      memoryAuditPath: '/Users/demo/.workmate/workmate/dreaming/dev-bot/memory-audit.md',
      activeMemoryCount: 105,
      memorySoftLimit: 100,
      config: { ...DEFAULT_BOT_DREAMING_CONFIG, enabled: true, memorySoftLimit: 100 },
    })
    expect(stage2).toContain('workmate memory verify')
    expect(stage2).toContain('git -C <repo> show <remoteRef>:<文件路径>')
    expect(stage2).toContain('容量超限强压缩（当前 105 / 100 条，超额 5 条）')

    // Compact MEMORY.md index renders 110 entries (including workspace-scoped paths) without truncating later categories
    expect(MEMORY_MARKDOWN_MAX_CHARS).toBe(24_000)
    const types: Array<LarkMemoryEntry['type']> = ['feedback', 'user', 'project', 'reference']
    const bulkEntries = Array.from({ length: 112 }, (_, idx) =>
      makeEntry({
        id: `mem-bulk-${String(idx).padStart(3, '0')}`,
        scope: idx % 3 === 0 ? 'workspace' : 'bot',
        scopeId: idx % 3 === 0 ? '/Users/demo/repos/service-a' : '',
        type: types[idx % types.length]!,
        title: `核心约定与决策索引条目 ${idx + 1}`,
        content: `详细背景正文：这是一段超过两百字的背景描述，用于验证索引化镜像仅保留简短一句话钩子而不会把整篇正文倾倒进索引文件导致后续大类被截断，编号 ${idx + 1}。`.repeat(
          2,
        ),
        tags: ['ops', `topic-${idx % 5}`],
      }),
    )
    const md = renderMemoryMarkdownProjection({
      botId: 'dev-bot',
      botName: '研发助手',
      entries: bulkEntries,
      generatedAtMs: nowMs,
    })
    expect(md).toContain('## 纠偏与规范 (`feedback` · 28)')
    expect(md).toContain('## 用户偏好 (`user` · 28)')
    expect(md).toContain('## 项目决策 (`project` · 28)')
    expect(md).toContain('## 外部参考 (`reference` · 28)')
    expect(md).not.toContain('因展示预算截断')
  })

  it('matches workspace scopes across parent/child directories strictly on path-segment boundaries', () => {
    expect(matchWorkspaceScope('/Users/demo/suite', '/Users/demo/suite/')).toBe('exact')
    expect(matchWorkspaceScope('/Users/demo/suite/sub-repo', '/Users/demo/suite')).toBe('related')
    expect(matchWorkspaceScope('/Users/demo/suite', '/Users/demo/suite/sub-repo/pkg')).toBe('related')
    // Sibling / prefix-adjacent directories must stay isolated
    expect(matchWorkspaceScope('/Users/demo/suite-v2', '/Users/demo/suite')).toBe('none')
    expect(matchWorkspaceScope('/Users/demo/suite0', '/Users/demo/suite')).toBe('none')
    expect(matchWorkspaceScope('/Users/demo/suite.git', '/Users/demo/suite')).toBe('none')
    expect(matchWorkspaceScope('/Users/demo/suite/repo-a', '/Users/demo/suite/repo-b')).toBe('none')
    // Filesystem roots only match themselves and never wildcard-expand
    expect(isFilesystemRootPath('/')).toBe(true)
    expect(isFilesystemRootPath('C:/')).toBe(true)
    expect(isFilesystemRootPath('/Users/demo')).toBe(false)
    expect(matchWorkspaceScope('/', '/')).toBe('exact')
    expect(matchWorkspaceScope('/', '/Users/demo/suite')).toBe('none')
    expect(matchWorkspaceScope('/Users/demo/suite', '/')).toBe('none')
    expect(listWorkspaceAncestorPaths('/Users/demo/suite/sub-repo')).toEqual([
      '/Users/demo/suite',
      '/Users/demo',
      '/Users',
    ])
    expect(listWorkspaceAncestorPaths('/repo')).toEqual([])
    expect(listWorkspaceAncestorPaths('/')).toEqual([])
  })

  it('splits wall-clock budget across stages, exposes skip badge formatting, and injects Stage 2 budget hint', () => {
    expect(MIN_DREAMING_MAX_DURATION_MINUTES).toBe(5)
    expect(MAX_DREAMING_MAX_DURATION_MINUTES).toBe(180)
    expect(BotDreamingConfigSchema.parse({ maxDurationMinutes: 180 }).maxDurationMinutes).toBe(180)
    expect(() => BotDreamingConfigSchema.parse({ maxDurationMinutes: 4 })).toThrow()
    expect(() => BotDreamingConfigSchema.parse({ maxDurationMinutes: 181 })).toThrow()

    // Short budget (<15m) stays unsplit
    expect(
      computeDreamStageBudgetPlan({
        maxDurationMinutes: 10,
        hasDeepStage: true,
        hasProactiveStage: true,
      }),
    ).toEqual({
      maxDurationMinutes: 10,
      totalBudgetMs: 600_000,
      proactiveReserveMinutes: 0,
      deepReserveMinutes: 0,
      stage1CutoffMs: 600_000,
      deepStartCutoffMs: 600_000,
    })

    // 45m full 3-stage plan reserves 11m for Stage 3 and 13m for Stage 2
    expect(
      computeDreamStageBudgetPlan({
        maxDurationMinutes: 45,
        hasDeepStage: true,
        hasProactiveStage: true,
      }),
    ).toEqual({
      maxDurationMinutes: 45,
      totalBudgetMs: 45 * 60_000,
      proactiveReserveMinutes: 11,
      deepReserveMinutes: 13,
      stage1CutoffMs: 21 * 60_000,
      deepStartCutoffMs: 34 * 60_000,
    })

    // 180m full 3-stage plan caps reserves at 20m (Stage 3) and 25m (Stage 2)
    expect(
      computeDreamStageBudgetPlan({
        maxDurationMinutes: 180,
        hasDeepStage: true,
        hasProactiveStage: true,
      }),
    ).toEqual({
      maxDurationMinutes: 180,
      totalBudgetMs: 180 * 60_000,
      proactiveReserveMinutes: 20,
      deepReserveMinutes: 25,
      stage1CutoffMs: 135 * 60_000,
      deepStartCutoffMs: 160 * 60_000,
    })

    // When Stage 3 is disabled, Stage 2 gets full remainder up to totalBudgetMs
    expect(
      computeDreamStageBudgetPlan({
        maxDurationMinutes: 45,
        hasDeepStage: true,
        hasProactiveStage: false,
      }),
    ).toMatchObject({
      proactiveReserveMinutes: 0,
      deepReserveMinutes: 13,
      stage1CutoffMs: 32 * 60_000,
      deepStartCutoffMs: 45 * 60_000,
    })

    expect(formatDreamSkippedBadge(undefined)).toBe('')
    expect(formatDreamSkippedBadge([{ stage: 'proactive_audit' }])).toBe('跳过阶段三')
    expect(formatDreamSkippedBadge([{ stage: 'deep_consolidate' }])).toBe('跳过阶段二')
    expect(formatDreamSkippedBadge([{ stage: 'ingest' }])).toBe('阶段一未排空')
    expect(
      formatDreamSkippedBadge([{ stage: 'ingest' }, { stage: 'proactive_audit' }]),
    ).toBe('跳过 2 个阶段')

    // Backward-compatible schema parsing with optional maxDurationMinutes & skippedStages
    const parsed = LarkDreamProactiveStatsSchema.parse({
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
          detail: '已达总时长上限 45m（已用 51m 26s），跳过前瞻盘点',
        },
      ],
    })
    expect(parsed.maxDurationMinutes).toBe(45)
    expect(parsed.skippedStages).toHaveLength(1)

    const legacyParsed = LarkDreamProactiveStatsSchema.parse({
      deepConsolidated: true,
      openLoopsAudited: false,
    })
    expect(legacyParsed.skippedStages).toBeUndefined()

    const budgetedPrompt = composeDreamDeepConsolidationPrompt({
      botId: 'dev-bot',
      botName: '研发助手',
      workingDir: '/Users/demo/demo-service',
      currentDateIso: '2026-12-05',
      memoryMarkdownPath: '/Users/demo/.workmate/workmate/memory/dev-bot/MEMORY.md',
      memoryAuditPath: '/Users/demo/.workmate/workmate/dreaming/dev-bot/memory-audit.md',
      activeMemoryCount: 40,
      stageBudgetMinutes: 15,
      reservedForProactiveMinutes: 11,
      config: { ...DEFAULT_BOT_DREAMING_CONFIG, enabled: true },
    })
    expect(budgetedPrompt).toContain('budget_minutes="15"')
    expect(budgetedPrompt).toContain('约 15 分钟内')
    expect(budgetedPrompt).toContain('预留约 11 分钟')
  })
})
