import { describe, expect, it } from 'vitest'
import {
  MEMORY_LAYER1_MAX_CHARS,
  compareMemoryEntriesByPriority,
  composeMemoryReminder,
  extractMemoryQueryTerms,
  renderMemoryMarkdownProjection,
  selectQueryMatchedMemories,
  type LarkMemoryEntry,
  type LarkMemoryScope,
  type LarkMemoryType,
} from '../src/memory.js'

const BASE_NOW_MS = Date.parse('2026-12-10T12:00:00Z')

function makeEntry(
  id: string,
  title: string,
  content: string,
  opts: {
    type?: LarkMemoryType
    scope?: LarkMemoryScope
    scopeId?: string
    pinned?: boolean
    tags?: string[]
    recallCount?: number
    updatedAtMs?: number
  } = {},
): LarkMemoryEntry {
  const ts = opts.updatedAtMs ?? BASE_NOW_MS
  return {
    id,
    botId: 'bot-bench',
    scope: opts.scope ?? 'bot',
    scopeId: opts.scopeId ?? '',
    type: opts.type ?? 'project',
    title,
    content,
    tags: opts.tags ?? [],
    status: 'active',
    confidence: 'high',
    pinned: Boolean(opts.pinned),
    recallCount: opts.recallCount ?? 0,
    lastVerifiedAtMs: ts,
    createdAtMs: ts,
    updatedAtMs: ts,
  }
}

describe('PR-1C: Chinese R&D recall benchmark, DF suppression, anti-starvation & MEMORY.md pinned retention', () => {
  it('achieves >= 85% Layer 1 query-aware hit rate across 30 high-frequency Chinese R&D queries without false expansions', () => {
    const benchmarkCases: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly content: string
      readonly query: string
    }> = [
      {
        id: 'rd-01',
        title: '上下文压缩触发阈值',
        content: '单轮上下文超过窗口上限时先执行摘要压缩再继续工具调用。',
        query: '上下文太长了怎么压缩',
      },
      {
        id: 'rd-02',
        title: '会话隔离与路由绑定',
        content: '每个飞书话题独立绑定一个会话状态机，避免串话。',
        query: '会话绑定规则是什么',
      },
      {
        id: 'rd-03',
        title: '对话历史分页拉取上限',
        content: '拉取群聊对话历史单次最多返回 50 条并按时间正序输出。',
        query: '对话历史一次拉多少条',
      },
      {
        id: 'rd-04',
        title: '上线前灰度检查清单',
        content: '生产上线前必须完成静态门禁与隔离环境验证。',
        query: '上线前需要检查什么',
      },
      {
        id: 'rd-05',
        title: '下线旧接口兼容窗口',
        content: '废弃端点需提前两个版本标记下线通知并保留日志告警。',
        query: '旧接口下线流程怎么走',
      },
      {
        id: 'rd-06',
        title: '用户权限分级基线',
        content: '区分管理员与普通用户权限，高危写操作必须二次确认。',
        query: '用户权限怎么分级的',
      },
      {
        id: 'rd-07',
        title: '应用凭据安全托管规范',
        content: '飞书应用秘钥仅写入本机受限目录，严禁硬编码进仓库。',
        query: '应用秘钥放哪里管理',
      },
      {
        id: 'rd-08',
        title: '外部工具调用超时控制',
        content: '同步工具调用必须显式配置超时上限与取消信号。',
        query: '工具调用超时怎么设置',
      },
      {
        id: 'rd-09',
        title: '连接池复用策略',
        content: '长连接客户端按机器人维度复用句柄，断线后指数退避重连。',
        query: '连接怎么复用的',
      },
      {
        id: 'rd-10',
        title: '性能压测基线指标',
        content: '热路径查询 P95 性能需稳定在 50 毫秒以内并监控慢 SQL。',
        query: '性能指标要求是多少',
      },
      {
        id: 'rd-11',
        title: '服务可用性降级预案',
        content: '上游依赖不可用时保障核心可用性并自动降级只读模式。',
        query: '可用性降级怎么做',
      },
      {
        id: 'rd-12',
        title: '入站事件去重窗口',
        content: '依据消息唯一标识在本地数据库内去重，防止重放重复回复。',
        query: '消息去重怎么实现的',
      },
      {
        id: 'rd-13',
        title: '缓存命中率观测口径',
        content: '统一按只读缓存命中次数除以总请求量计算命中率。',
        query: '缓存命中率怎么统计',
      },
      {
        id: 'rd-14',
        title: '进程中断恢复流程',
        content: '服务异常中断重启后自动扫描未闭环轮次并提示恢复。',
        query: '任务中断后怎么恢复',
      },
      {
        id: 'rd-15',
        title: '重要变更审批红线',
        content: '涉及生产数据迁移的重要变更必须经过人工复核确认。',
        query: '重要变更要走什么审批',
      },
      {
        id: 'rd-16',
        title: '飞书接口限流退避参数',
        content: '触发限流错误码时按重试窗口退避，禁止高频死循环重试。',
        query: '遇到限流怎么处理',
      },
      {
        id: 'rd-17',
        title: '版本发版流水线规范',
        content: '标准发版必须先打标签、跑完测试与隐私校验后再推送产物。',
        query: '发版流程有哪些步骤',
      },
      {
        id: 'rd-18',
        title: '插件热更新无缝切流',
        content: '热更新期间先等待在途轮次收尾再切换新版本句柄。',
        query: '热更新会不会断掉会话',
      },
      {
        id: 'rd-19',
        title: '群聊触发白名单配置',
        content: '仅允许白名单内的群聊触发自动监听与免点名分流。',
        query: '白名单在哪里配置',
      },
      {
        id: 'rd-20',
        title: '高危指令审批卡片机制',
        content: '终端写操作默认下发飞书交互审批卡片，等待操作者授权。',
        query: '审批卡片怎么触发',
      },
      {
        id: 'rd-21',
        title: '模型服务降级切换规则',
        content: '主模型持续报错时平滑降级到备选模型并记录错误码。',
        query: '模型降级怎么切换',
      },
      {
        id: 'rd-22',
        title: '后台任务超时清理策略',
        content: '长耗时任务超过超时阈值后强制终止并释放占用锁。',
        query: '超时任务怎么清理',
      },
      {
        id: 'rd-23',
        title: '单会话并发串行队列',
        content: '同一会话内的并发入站消息进入队列串行执行防止竞态。',
        query: '并发消息会乱序吗',
      },
      {
        id: 'rd-24',
        title: '发布故障快速回滚步骤',
        content: '线上异常时先回滚到上一个稳定版本包再排查根因。',
        query: '出问题怎么回滚',
      },
      {
        id: 'rd-25',
        title: '开源提交脱敏检查清单',
        content: '所有日志截图和测试用例提交前必须彻底脱敏避免泄露隐私。',
        query: '提交前脱敏检查什么',
      },
      {
        id: 'rd-26',
        title: '慢查询告警阈值设定',
        content: '单条查询耗时超过百毫秒计入慢查询并在面板发出告警。',
        query: '告警阈值设了多少',
      },
      {
        id: 'rd-27',
        title: '双时态记忆归档机制',
        content: '过时事实标记为已替代保留演进链路，不直接物理擦除记忆。',
        query: '记忆归档会删数据吗',
      },
      {
        id: 'rd-28',
        title: '跨机器人权限隔离原则',
        content: '智能体会话严格限定在所属机器人权限范围内，拒绝越权读写。',
        query: '跨机器人权限怎么隔离',
      },
      {
        id: 'rd-29',
        title: '预编译语句缓存淘汰上限',
        content: '数据库语句缓存采用最近最少使用策略并设定条目上限。',
        query: '语句缓存上限是多少',
      },
      {
        id: 'rd-30',
        title: '五级入站消息路由顺序',
        content: '消息路由依次按话题绑定、引用回复、点名触发和监听规则匹配。',
        query: '消息路由优先级是什么',
      },
    ]

    // Add 15 noise global feedback entries (all older or zero-recall) to ensure targets must be
    // promoted by query-aware recall rather than falling into Layer 1 by sheer luck.
    const noiseEntries: LarkMemoryEntry[] = Array.from({ length: 15 }, (_, idx) =>
      makeEntry(
        `noise-fb-${idx}`,
        `日常协作沟通风格偏好 ${idx + 1}`,
        `WorkMate 协作提示：回复结论先行、精简排版、保持中文直白表达（条目 ${idx + 1}）。`,
        {
          type: 'feedback',
          scope: 'bot',
          updatedAtMs: BASE_NOW_MS + 1000 + idx,
        },
      ),
    )

    const corpus: LarkMemoryEntry[] = [
      ...noiseEntries,
      ...benchmarkCases.map((c, idx) =>
        makeEntry(c.id, c.title, `WorkMate 工程基线：${c.content}`, {
          type: idx % 2 === 0 ? 'project' : 'reference',
          scope: 'bot',
          updatedAtMs: BASE_NOW_MS - idx * 1000,
        }),
      ),
    ]

    let hits = 0
    const misses: string[] = []
    for (const c of benchmarkCases) {
      const result = composeMemoryReminder({
        botId: 'bot-bench',
        entries: corpus,
        queryText: c.query,
        markdownPath: '/tmp/workmate-demo/memory/bot-bench/MEMORY.md',
      })
      if (result?.expandedEntryIds.includes(c.id)) {
        hits += 1
      } else {
        misses.push(`${c.id}(${c.query})`)
      }
    }

    const hitRate = hits / benchmarkCases.length
    expect(hitRate, `Missed queries (${misses.length}): ${misses.join(', ')}`).toBeGreaterThanOrEqual(
      0.85,
    )

    // Unrelated casual queries must not falsely expand technical memories
    for (const casualQuery of ['中午吃什么好呢', '今天天气真不错', '周末去哪里玩']) {
      const matched = selectQueryMatchedMemories(corpus, casualQuery)
      expect(matched).toHaveLength(0)
    }
  })

  it('precompiles short ASCII regexes, suppresses ubiquitous DF terms, and prevents workspace entries from being starved by global feedback', () => {
    const terms = extractMemoryQueryTerms('WorkMate CI 限流')
    expect(terms.asciiTokenRegexes.has('ci')).toBe(true)
    expect(terms.cjkBigrams).toContain('限流')

    // DF suppression: 10 entries contain ubiquitous "WorkMate", only 1 contains "限流"
    const dfCorpus: LarkMemoryEntry[] = [
      ...Array.from({ length: 10 }, (_, idx) =>
        makeEntry(`wm-generic-${idx}`, `WorkMate 常规说明 ${idx}`, 'WorkMate 基础文档条目。', {
          type: 'project',
          tags: ['workmate'],
        }),
      ),
      makeEntry('wm-ratelimit', '飞书接口限流退避', 'WorkMate 触发限流后的退避窗口配置。', {
        type: 'reference',
        tags: ['ratelimit'],
      }),
    ]
    const matched = selectQueryMatchedMemories(dfCorpus, 'WorkMate 限流退避')
    expect(matched[0]?.id).toBe('wm-ratelimit')

    // Anti-starvation: 20 zero-recall global feedback entries must NOT starve an exact-workspace project entry
    const workspaceDir = '/repos/demo-service'
    const pinnedGlobal = makeEntry('pin-1', '全局硬红线', '严禁直接推送主分支。', {
      type: 'feedback',
      scope: 'bot',
      pinned: true,
    })
    const globalNoise = Array.from({ length: 20 }, (_, idx) =>
      makeEntry(`fb-${idx}`, `通用口吻规则 ${idx}`, '保持回复简短清晰。', {
        type: 'feedback',
        scope: 'bot',
        recallCount: 0,
      }),
    )
    const exactWorkspaceProject = makeEntry(
      'ws-proj-1',
      '当前仓库发布门禁',
      '必须执行完整测试与静态类型检查后才允许发起合并请求。',
      {
        type: 'project',
        scope: 'workspace',
        scopeId: workspaceDir,
        recallCount: 2,
      },
    )

    const ranked = [pinnedGlobal, ...globalNoise, exactWorkspaceProject].sort((a, b) =>
      compareMemoryEntriesByPriority(a, b, BASE_NOW_MS, { workingDir: workspaceDir }),
    )
    expect(ranked[0]?.id).toBe('pin-1')
    expect(ranked[1]?.id).toBe('ws-proj-1')

    const composed = composeMemoryReminder({
      botId: 'bot-bench',
      entries: ranked,
      markdownPath: '/tmp/workmate-demo/memory/bot-bench/MEMORY.md',
    })
    expect(MEMORY_LAYER1_MAX_CHARS).toBe(2000)
    expect(composed).toBeDefined()
    expect(composed!.includedEntryIds[0]).toBe('pin-1')
    expect(composed!.includedEntryIds).toContain('ws-proj-1')
    expect(composed!.reminder.length).toBeLessThanOrEqual(MEMORY_LAYER1_MAX_CHARS)

    // Tight-budget demotedToIndex: demoted non-pinned query matches must NEVER displace pinned anchors
    const pinnedTwo = makeEntry('pin-2', '严禁触碰正式服', '隔离验证仅限测试实例。', {
      type: 'feedback',
      scope: 'bot',
      pinned: true,
    })
    const longMatch1 = makeEntry(
      'q-long-1',
      '限流退避超长说明 A',
      '限流'.repeat(60) + '完整退避算法参数详情。',
      { type: 'reference', scope: 'bot' },
    )
    const longMatch2 = makeEntry(
      'q-long-2',
      '限流退避超长说明 B',
      '限流'.repeat(60) + '次级退避参数详情。',
      { type: 'reference', scope: 'bot' },
    )
    const tight = composeMemoryReminder({
      botId: 'bot-bench',
      entries: [pinnedGlobal, pinnedTwo, longMatch1, longMatch2],
      queryText: '限流退避怎么配',
      maxChars: 520,
    })
    expect(tight).toBeDefined()
    expect(tight!.includedEntryIds).toContain('pin-1')
    expect(tight!.includedEntryIds).toContain('pin-2')
    expect(tight!.reminder.length).toBeLessThanOrEqual(520)
  })

  it('retains trailing pinned project/reference entries in MEMORY.md projection even past 180 feedback entries', () => {
    const entries: LarkMemoryEntry[] = [
      ...Array.from({ length: 190 }, (_, idx) =>
        makeEntry(
          `fb-bulk-${idx}`,
          `历史纠偏条目 ${idx + 1}`,
          `这是第 ${idx + 1} 条用于测试篇幅上限的反馈记录。`,
          { type: 'feedback', scope: 'bot', pinned: false },
        ),
      ),
      makeEntry(
        'ref-pinned-tail',
        '核心线上排障手册入口',
        '所有线上故障排障优先查看隔离诊断端点并保留快照日志。',
        { type: 'reference', scope: 'bot', pinned: true },
      ),
      makeEntry(
        'proj-pinned-tail',
        '主分支保护红线',
        '任何自动变更必须在独立工作树提交并经过双人复核。',
        { type: 'project', scope: 'bot', pinned: true },
      ),
    ]

    const md = renderMemoryMarkdownProjection({
      botId: 'bot-bench',
      botName: '基准测试助手',
      entries,
      generatedAtMs: BASE_NOW_MS,
    })
    const lines = md.split('\n')

    expect(lines.length).toBeLessThanOrEqual(200)
    expect(md.length).toBeLessThanOrEqual(24_000)
    expect(md).toContain('## 核心置顶')
    expect(md).toContain('核心线上排障手册入口')
    expect(md).toContain('主分支保护红线')
    expect(md).toContain('[置顶]')
  })
})
