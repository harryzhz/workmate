import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatTargetResolver } from '../src/storage/chat-target-resolver.js'
import { ConfigRepo } from '../src/storage/config-repo.js'
import { BridgeDatabase } from '../src/storage/database.js'
import { buildListenerSummary } from '../src/storage/observability/breakdowns.js'
import {
  P2P_CHAT_FILTER_VALUE,
  type RawUsageEventRow,
} from '../src/storage/observability/window-totals.js'

const tempDirs: string[] = []
const openDbs: BridgeDatabase[] = []

function createConfigFixture(): ConfigRepo {
  const dir = mkdtempSync(join(tmpdir(), 'workmate-listener-summary-'))
  tempDirs.push(dir)
  const db = new BridgeDatabase(join(dir, 'workmate.db'))
  openDbs.push(db)
  return new ConfigRepo(db, dir)
}

function seedBot(config: ConfigRepo, id: string, name: string): void {
  config.upsertBot({
    id,
    name,
    enabled: true,
    larkAppId: `cli_demo_${id}`,
    larkAppSecret: `sec_${id}`,
    defaultWorkingDir: `/Users/demo/${id}`,
  })
}

function makeRow(overrides: Partial<RawUsageEventRow> = {}): RawUsageEventRow {
  return {
    timestamp_ms: 1_760_000_000_000,
    record_kind: 'turn',
    bot_id: 'bot-alpha',
    chat_id: 'chat-ops',
    chat_type: 'group',
    session_id: 'sess-1',
    sender_id: 'ou_member_1',
    sender_name: 'Alex',
    sender_type: 'user',
    trigger: 'listener',
    listener_name: '',
    silence_source: '',
    agent_preset: 'codex',
    provider: 'openai',
    model: 'gpt-5.4',
    outcome: 'replied',
    error_code: '',
    latency_ms: 1_000,
    queue_wait_ms: 0,
    exec_ms: 1_000,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    tool_calls: 0,
    tool_errors: 0,
    ...overrides,
  }
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('buildListenerSummary', () => {
  it('classifies group vs delegation rules, resolves enabled state and templateKey, and skips non-listener/system/p2p rows', () => {
    const config = createConfigFixture()
    seedBot(config, 'bot-alpha', 'AlphaBot')
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'chat-ops',
      chatName: '线上运维群',
      enabled: true,
      listener: {
        enabled: true,
        templateKey: 'alert',
        name: '告警巡检',
        prompt: '排查告警',
      },
    })
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'chat-muted',
      chatName: '已停用监听群',
      enabled: true,
      listener: {
        enabled: false,
        templateKey: 'qa',
        name: '已关规则',
        prompt: '历史规则',
      },
    })

    const rows: RawUsageEventRow[] = [
      // Ignored rows: system bot, p2p chat, non-listener mention without listener_name
      makeRow({ bot_id: 'system', chat_id: 'chat-ops', trigger: 'listener', total_tokens: 999 }),
      makeRow({ chat_type: 'p2p', chat_id: 'chat-p2p', trigger: 'listener', total_tokens: 888 }),
      makeRow({ trigger: 'mention', listener_name: '', total_tokens: 777 }),
      // Active group rule (falls back to configured listener.name)
      makeRow({
        chat_id: 'chat-ops',
        session_id: 'sess-ops-1',
        trigger: 'listener',
        listener_name: '',
        outcome: 'replied',
        latency_ms: 1_200,
      }),
      // Disabled group rule still attributed via explicit listener_name even with non-listener trigger
      makeRow({
        chat_id: 'chat-muted',
        session_id: 'sess-muted-1',
        trigger: 'triage',
        listener_name: '已关规则',
        outcome: 'quick_reply',
        latency_ms: 600,
      }),
      // Delegation via silence_source === 'delegation' (default name '委派事项跟进', always disabled, no templateKey)
      makeRow({
        chat_id: 'chat-ops',
        session_id: 'sess-del-1',
        trigger: 'listener',
        listener_name: '',
        silence_source: 'delegation',
        outcome: 'silent_skip',
        latency_ms: 400,
      }),
      // Delegation via explicit listener_name === '委派事项跟进'
      makeRow({
        chat_id: 'chat-ops',
        session_id: 'sess-del-2',
        trigger: 'mention',
        listener_name: '委派事项跟进',
        outcome: 'completed',
        latency_ms: 800,
      }),
    ]

    const summary = buildListenerSummary(config, rows, {
      botId: '',
      chatId: '',
      senderId: '',
    })

    expect(summary.configuredRules).toBe(1)
    expect(summary.activeRules).toBe(3)
    expect(summary.totalHits).toBe(4)
    expect(summary.totalTokens).toBe(0)

    const byKey = new Map(summary.rules.map((r) => [r.key, r]))
    const opsRule = byKey.get('bot-alpha:chat-ops:告警巡检')
    expect(opsRule).toMatchObject({
      kind: 'group',
      enabled: true,
      templateKey: 'alert',
      hits: 1,
      replied: 1,
    })

    const mutedRule = byKey.get('bot-alpha:chat-muted:已关规则')
    expect(mutedRule).toMatchObject({
      kind: 'group',
      enabled: false,
      templateKey: 'qa',
      hits: 1,
      replied: 1,
    })

    const delegationRule = byKey.get('bot-alpha:chat-ops:委派事项跟进')
    expect(delegationRule).toMatchObject({
      kind: 'delegation',
      enabled: false,
      hits: 2,
      replied: 1,
      silentSkipped: 1,
      workerSilent: 1,
    })
    expect('templateKey' in delegationRule!).toBe(false)
  })

  it('attributes llm_step tokens via sessionRuleMap first and falls back to row rule meta when unmapped', () => {
    const config = createConfigFixture()
    seedBot(config, 'bot-alpha', 'AlphaBot')
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'chat-ops',
      chatName: '研发群',
      enabled: true,
      listener: { enabled: true, name: '告警巡检', prompt: 'p' },
    })

    const rows: RawUsageEventRow[] = [
      // Turn registers session_id -> bot-alpha:chat-ops:自定义规则
      makeRow({
        timestamp_ms: 1_000,
        record_kind: 'turn',
        session_id: 'sess-mapped',
        listener_name: '自定义规则',
        outcome: 'replied',
        total_tokens: 100,
      }),
      // llm_step omits listener_name and trigger='mention' -> still maps to 自定义规则 via sessionRuleMap
      makeRow({
        timestamp_ms: 5_000,
        record_kind: 'llm_step',
        session_id: 'sess-mapped',
        trigger: 'mention',
        listener_name: '',
        total_tokens: 450,
      }),
      // Unmapped llm_step with listener trigger -> falls back to resolveRuleMeta (告警巡检)
      makeRow({
        timestamp_ms: 8_000,
        record_kind: 'llm_step',
        session_id: 'sess-unmapped',
        trigger: 'listener',
        listener_name: '',
        total_tokens: 300,
      }),
    ]

    const summary = buildListenerSummary(config, rows, {
      botId: '',
      chatId: '',
      senderId: '',
    })

    const byName = new Map(summary.rules.map((r) => [r.ruleName, r]))
    expect(byName.get('自定义规则')?.totalTokens).toBe(550)
    expect(byName.get('自定义规则')?.lastTriggeredAtMs).toBe(5_000)
    expect(byName.get('告警巡检')?.totalTokens).toBe(300)
    expect(byName.get('告警巡检')?.lastTriggeredAtMs).toBe(8_000)
    expect(summary.totalTokens).toBe(850)
  })

  it('aggregates turn outcomes, triage vs worker silence (including legacy triage- prefix), errors, and latency percentiles', () => {
    const config = createConfigFixture()
    seedBot(config, 'bot-alpha', 'AlphaBot')
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'chat-ops',
      chatName: '研发群',
      enabled: true,
      listener: { enabled: true, name: '告警巡检', prompt: 'p' },
    })

    const rows: RawUsageEventRow[] = [
      // Triage silent marker row for sess-triaged
      makeRow({
        record_kind: 'triage',
        session_id: 'sess-triaged',
        outcome: 'silent',
        total_tokens: 50,
        latency_ms: 9_999,
      }),
      // Replied variants: replied, quick_reply, completed (one with null latency ignored in samples)
      makeRow({ session_id: 's-r1', outcome: 'replied', latency_ms: 1_000 }),
      makeRow({ session_id: 's-r2', outcome: 'quick_reply', latency_ms: 2_000 }),
      makeRow({ session_id: 's-r3', outcome: 'completed', latency_ms: null }),
      // Silent variants:
      // 1) explicit silence_source='triage'
      makeRow({
        session_id: 's-s1',
        outcome: 'silent_skip',
        silence_source: 'triage',
        latency_ms: 300,
      }),
      // 2) legacy empty silence_source matched via triageSilentSessionIds
      makeRow({
        session_id: 'sess-triaged',
        outcome: 'silent_skip',
        silence_source: '',
        latency_ms: 500,
      }),
      // 3) legacy empty silence_source matched via triage- session prefix
      makeRow({
        session_id: 'triage-legacy-1',
        outcome: 'silent_skip',
        silence_source: '',
        latency_ms: 700,
      }),
      // 4) explicit worker silence overrides triage- prefix
      makeRow({
        session_id: 'triage-worker-override',
        outcome: 'silent_skip',
        silence_source: 'worker',
        latency_ms: 900,
      }),
      // Error & aborted (negative latency ignored)
      makeRow({ session_id: 's-e1', outcome: 'error', latency_ms: 5_000 }),
      makeRow({ session_id: 's-e2', outcome: 'aborted', latency_ms: -10 }),
    ]

    const summary = buildListenerSummary(config, rows, {
      botId: '',
      chatId: '',
      senderId: '',
    })

    expect(summary.totalHits).toBe(9)
    expect(summary.totalReplied).toBe(3)
    expect(summary.totalSilentSkipped).toBe(4)
    expect(summary.totalTriageSilent).toBe(3)
    expect(summary.totalWorkerSilent).toBe(1)
    expect(summary.totalErrors).toBe(2)
    expect(summary.totalTokens).toBe(50)
    expect(summary.replyRate).toBe(33.3)
    expect(summary.silentRate).toBe(44.4)
    expect(summary.latencySamples).toBe(7)
    expect(summary.repliedAvgLatencyMs).toBe(1_500)
    expect(summary.silentAvgLatencyMs).toBe(600)
    expect(summary.maxLatencyMs).toBe(5_000)

    const rule = summary.rules[0]!
    expect(rule.replied).toBe(3)
    expect(rule.triageSilent).toBe(3)
    expect(rule.workerSilent).toBe(1)
    expect(rule.errors).toBe(2)
    expect(rule.latencySamples).toBe(7)
    expect(rule.latencyHistogram.reduce((acc, b) => acc + b.count, 0)).toBe(7)
  })

  it('computes hits as max(resolved, inbound) and respects p2p, senderId, botId, and chatId filters', () => {
    const config = createConfigFixture()
    seedBot(config, 'bot-alpha', 'AlphaBot')
    seedBot(config, 'bot-beta', 'BetaBot')
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'chat-a',
      chatName: 'A群',
      enabled: true,
      listener: { enabled: true, name: '规则A', prompt: 'p' },
    })
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'chat-b',
      chatName: 'B群',
      enabled: true,
      listener: { enabled: true, name: '规则B', prompt: 'p' },
    })
    config.upsertGroup({
      botId: 'bot-beta',
      chatId: 'chat-c',
      chatName: 'C群',
      enabled: true,
      listener: { enabled: true, name: '规则C', prompt: 'p' },
    })

    const rows: RawUsageEventRow[] = [
      // 3 non-ignored inbound + 1 ignored inbound vs 1 replied turn => hits = max(1, 3) = 3
      makeRow({ chat_id: 'chat-a', record_kind: 'inbound', outcome: 'accepted' }),
      makeRow({ chat_id: 'chat-a', record_kind: 'inbound', outcome: 'accepted' }),
      makeRow({ chat_id: 'chat-a', record_kind: 'inbound', outcome: 'accepted' }),
      makeRow({ chat_id: 'chat-a', record_kind: 'inbound', outcome: 'ignored' }),
      makeRow({ chat_id: 'chat-a', record_kind: 'turn', outcome: 'replied', latency_ms: 1_000 }),
    ]

    // Unfiltered: 3 configured enabled rules seeded (including 2 dormant 0-hit rules), 1 active rule
    const allSummary = buildListenerSummary(config, rows, {
      botId: '',
      chatId: '',
      senderId: '',
    })
    expect(allSummary.configuredRules).toBe(3)
    expect(allSummary.activeRules).toBe(1)
    expect(allSummary.totalHits).toBe(3)
    expect(allSummary.rules).toHaveLength(3)
    expect(allSummary.rules[0]).toMatchObject({
      ruleName: '规则A',
      hits: 3,
      replied: 1,
      replyRate: 33.3,
    })

    // senderId filter: counts configuredRules but does NOT pre-seed 0-hit rules
    const senderFiltered = buildListenerSummary(config, rows, {
      botId: 'bot-alpha',
      chatId: '',
      senderId: 'ou_member_1',
    })
    expect(senderFiltered.configuredRules).toBe(2)
    expect(senderFiltered.activeRules).toBe(1)
    expect(senderFiltered.rules.map((r) => r.ruleName)).toEqual(['规则A'])

    // chatId filter: narrows configuredRules to matching chat
    const chatFiltered = buildListenerSummary(config, rows, {
      botId: 'bot-alpha',
      chatId: 'chat-b',
      senderId: '',
    })
    expect(chatFiltered.configuredRules).toBe(1)
    expect(chatFiltered.rules.some((r) => r.ruleName === '规则B' && r.hits === 0)).toBe(true)

    // P2P chat filter: configuredRules must be 0 and no group rules pre-seeded
    const p2pFiltered = buildListenerSummary(config, [], {
      botId: '',
      chatId: P2P_CHAT_FILTER_VALUE,
      senderId: '',
    })
    expect(p2pFiltered.configuredRules).toBe(0)
    expect(p2pFiltered.activeRules).toBe(0)
    expect(p2pFiltered.rules).toEqual([])
  })

  it('sorts ruleRows deterministically across all 5 tie-break levels and resolves chat names through all fallback tiers', () => {
    const config = createConfigFixture()
    seedBot(config, 'bot-alpha', 'AlphaBot')
    seedBot(config, 'bot-beta', 'BetaBot')

    // Tier 1: configured group chatName
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'oc_tier1',
      chatName: '配置群名',
      enabled: true,
      listener: { enabled: true, name: '规则一', prompt: 'p' },
    })
    // Tier 2: discovered chat name (no group config)
    config.mergeDiscoveredChats('bot-alpha', [
      {
        chatId: 'oc_tier2',
        name: '发现群名',
        chatType: 'group',
        updatedAtMs: 1_760_000_000_000,
      },
    ])
    // Tier 4: cross-bot group name index (bot-beta knows oc_tier4, bot-alpha does not)
    config.upsertGroup({
      botId: 'bot-beta',
      chatId: 'oc_tier4',
      chatName: '跨伙伴群名',
      enabled: false,
      listener: { enabled: false, name: '忽略', prompt: '' },
    })
    // Enabled vs disabled groups for 5-level sort test
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'oc_sort_enabled',
      chatName: '排序群',
      enabled: true,
      listener: { enabled: true, name: '乙规则', prompt: 'p' },
    })
    config.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'oc_sort_enabled2',
      chatName: '排序群2',
      enabled: true,
      listener: { enabled: true, name: '甲规则', prompt: 'p' },
    })

    // Tier 3: config.resolveChatName override for oc_tier3
    const origResolveChatName = config.resolveChatName.bind(config)
    vi.spyOn(config, 'resolveChatName').mockImplementation((botId, chatId) => {
      if (botId === 'bot-alpha' && chatId === 'oc_tier3') return '直查群名'
      return origResolveChatName(botId, chatId)
    })

    // Tier 5: targetResolver fallback for oc_tier5
    const targetResolver = {
      resolveChatTarget: vi.fn((botId: string, chatId: string) => ({
        botId,
        chatId,
        chatType: 'group' as const,
        ...(chatId === 'oc_tier5' ? { chatName: '解析器群名' } : {}),
      })),
    } as unknown as ChatTargetResolver

    const rows: RawUsageEventRow[] = [
      // Level 1 winner: hits = 2
      makeRow({ chat_id: 'oc_tier1', listener_name: '高命中', outcome: 'replied', latency_ms: 100 }),
      makeRow({ chat_id: 'oc_tier1', listener_name: '高命中', outcome: 'replied', latency_ms: 100 }),
      // Level 2 winner among hits = 1: higher totalTokens (500 vs 100)
      makeRow({
        chat_id: 'oc_tier2',
        listener_name: '高Token',
        outcome: 'replied',
        total_tokens: 500,
        latency_ms: 100,
      }),
      // Level 3 winner among hits = 1, tokens = 100: higher p95LatencyMs (900 vs 200)
      makeRow({
        chat_id: 'oc_tier3',
        listener_name: '高延迟',
        outcome: 'replied',
        total_tokens: 100,
        latency_ms: 900,
      }),
      // Level 4 & 5 ties: hits = 1, tokens = 100, p95 = 200
      // enabled=true ('甲规则' before '乙规则' in zh-CN) ahead of enabled=false ('丙规则' / '丁规则')
      makeRow({
        chat_id: 'oc_sort_enabled',
        listener_name: '乙规则',
        outcome: 'replied',
        total_tokens: 100,
        latency_ms: 200,
      }),
      makeRow({
        chat_id: 'oc_sort_enabled2',
        listener_name: '甲规则',
        outcome: 'replied',
        total_tokens: 100,
        latency_ms: 200,
      }),
      makeRow({
        chat_id: 'oc_tier4',
        listener_name: '丁规则',
        outcome: 'replied',
        total_tokens: 100,
        latency_ms: 200,
      }),
      makeRow({
        chat_id: 'oc_tier5',
        listener_name: '丙规则',
        outcome: 'replied',
        total_tokens: 100,
        latency_ms: 200,
      }),
      makeRow({
        chat_id: 'oc_tier6',
        listener_name: '戊规则',
        outcome: 'replied',
        total_tokens: 100,
        latency_ms: 200,
      }),
    ]

    const summary = buildListenerSummary(
      config,
      rows,
      { botId: '', chatId: '', senderId: '' },
      targetResolver,
    )

    // Filter out the 0-hit pre-seeded '规则一' to verify active order cleanly
    const activeNames = summary.rules.filter((r) => r.hits > 0).map((r) => r.ruleName)
    expect(activeNames).toEqual([
      '高命中',
      '高Token',
      '高延迟',
      '甲规则',
      '乙规则',
      '丙规则',
      '丁规则',
      '戊规则',
    ])

    const chatNameByRule = new Map(summary.rules.map((r) => [r.ruleName, r.chatName]))
    expect(chatNameByRule.get('高命中')).toBe('配置群名')
    expect(chatNameByRule.get('高Token')).toBe('发现群名')
    expect(chatNameByRule.get('高延迟')).toBe('直查群名')
    expect(chatNameByRule.get('丁规则')).toBe('跨伙伴群名')
    expect(chatNameByRule.get('丙规则')).toBe('解析器群名')
    expect(chatNameByRule.get('戊规则')).toBe('未命名群聊')

    // Without targetResolver, unknown chat also falls back cleanly to '未命名群聊'
    const noResolverSummary = buildListenerSummary(config, [
      makeRow({ chat_id: 'oc_tier5', listener_name: '无解析器规则', outcome: 'replied' }),
    ], { botId: '', chatId: '', senderId: '' })
    const noResolverRule = noResolverSummary.rules.find((r) => r.ruleName === '无解析器规则')
    expect(noResolverRule?.chatName).toBe('未命名群聊')
  })
})
