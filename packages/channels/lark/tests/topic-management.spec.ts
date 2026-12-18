import { describe, expect, it } from 'vitest'
import {
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  buildFeishuThreadAppLink,
  buildReplyCard,
  buildReplyPost,
  buildTopicListCard,
  buildTopicSummaryCard,
  decideLarkRouting,
  deriveHeuristicTopicTitle,
  formatFooterTopicTitle,
  normalizeTopicTitle,
  parseSlashCommand,
  resolveEffectiveCardBot,
  resolveEffectiveTopicStatusReaction,
  resolveReplyFooterParts,
  type InboundLarkMessage,
  type LarkBotConfig,
} from '../src/index.js'

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: 'bot_demo',
    name: 'DemoBot',
    larkAppId: 'cli_demo',
    larkAppSecret: 'sec_demo',
    defaultWorkingDir: '/Users/demo/project',
    ...overrides,
  })
}

function makeGroupMessage(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot_demo',
    larkAppId: 'cli_demo',
    botOpenId: 'ou_bot',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    msgType: 'text',
    senderOpenId: 'ou_alice',
    senderType: 'user',
    text: 'hello',
    rawContent: '{"text":"hello"}',
    mentions: [],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe('topic-title pure algorithms', () => {
  it('strips greeting/request prefixes, mentions, prompt markup, and code blocks while preserving PR/Issue refs', () => {
    expect(deriveHeuristicTopicTitle('你好，帮我排查一下登录超时问题')).toBe('登录超时问题')
    expect(
      deriveHeuristicTopicTitle(
        '<system_reminder>ignored</system_reminder><user_message><at user_id="ou_bot">Bot</at> 请帮我看看 https://github.com/org/repo/pull/128 的合并冲突\n```ts\nconst a = 1\n```</user_message>',
      ),
    ).toBe('PR #128 的合并冲突')
    expect(
      deriveHeuristicTopicTitle('麻烦看下 https://example.com/team/app/issues/42 报错'),
    ).toBe('Issue #42 报错')
    expect(
      deriveHeuristicTopicTitle('帮我看下 https://example.com/group/repo/merge_requests/19 改动'),
    ).toBe('MR !19 改动')
  })

  it('keeps original meaningful text when stripping polite prefix would leave < 4 chars', () => {
    expect(deriveHeuristicTopicTitle('你好世界')).toBe('你好世界')
    expect(deriveHeuristicTopicTitle('请看下Bug')).toBe('请看下Bug')
  })

  it('redacts secrets/PII, truncates long titles by visual width, and falls back for image-only messages', () => {
    const redacted = deriveHeuristicTopicTitle(
      '联系 alice@example.com 或 13800138000 处理 Bearer secret_tok_999 问题',
    )
    expect(redacted).not.toContain('alice@example.com')
    expect(redacted).not.toContain('13800138000')
    expect(redacted).not.toContain('secret_tok_999')

    const longCn =
      '关于分布式任务调度系统在高并发峰值期间出现偶发队列堆积与超时重试风暴的深度根因排查'
    const truncated = deriveHeuristicTopicTitle(longCn)
    expect(truncated.endsWith('…')).toBe(true)
    expect([...truncated].length).toBeLessThanOrEqual(22)

    expect(deriveHeuristicTopicTitle('', { hasImages: true })).toBe('图片讨论')
    expect(deriveHeuristicTopicTitle('[图片消息]', { hasImages: true })).toBe('图片讨论')
    expect(deriveHeuristicTopicTitle('', { hasImages: false })).toBe('')
  })

  it('normalizes manual titles to single-line redacted strings and formats footer titles compactly', () => {
    expect(normalizeTopicTitle('  发布前检查\n带 token=secret123  ')).toBe(
      '发布前检查 带 [REDACTED_SECRET]',
    )
    expect(formatFooterTopicTitle('`加粗` **话题** 标题')).toBe('加粗 话题 标题')
  })

  it('builds Feishu thread AppLinks only when both chatId and threadId carry valid prefixes', () => {
    expect(buildFeishuThreadAppLink('oc_team', 'omt_thread_1')).toBe(
      'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_team&open_thread_id=omt_thread_1&thread_position=-1',
    )
    expect(buildFeishuThreadAppLink('invalid_chat', 'omt_thread_1')).toBeUndefined()
    expect(buildFeishuThreadAppLink('oc_team', 'om_msg_1')).toBeUndefined()
    expect(buildFeishuThreadAppLink('oc_team', '')).toBeUndefined()
  })
})

describe('reply footer topic title & effective config inheritance', () => {
  it('places topic title first in Card 2.0 and post footers even when model & signature are disabled', () => {
    const bot = makeBot({
      replyFooterEnabled: false,
      replyFooterModel: false,
      replyFooterSignature: false,
      replyFooterTopicTitle: true,
      dshSessionLinkInCard: false,
    })

    const parts = resolveReplyFooterParts({ bot, topicTitle: '修复登录态超时' })
    expect(parts?.textLabels).toEqual(['📌 修复登录态超时'])

    const card = buildReplyCard({ markdown: '已完成修复', bot, topicTitle: '修复登录态超时' }) as {
      body: { elements: Array<{ tag: string; content?: string }> }
    }
    const footerEl = card.body.elements[card.body.elements.length - 1]
    expect(footerEl?.content).toContain('📌 修复登录态超时')

    const post = buildReplyPost({ markdown: '已完成修复', bot, topicTitle: '修复登录态超时' }) as {
      zh_cn: { content: Array<Array<{ tag: string; text?: string }>> }
    }
    const lastRow = post.zh_cn.content[post.zh_cn.content.length - 1]
    expect(lastRow?.[0]?.text).toBe('> 📌 修复登录态超时')
  })

  it('orders topic title before signature, model, and session link; omits when disabled or absent', () => {
    const bot = makeBot({
      replyFooterEnabled: true,
      replyFooterSignature: true,
      replyFooterModel: true,
      replyFooterTopicTitle: true,
      signature: '仅供参考',
      dshSessionLinkInCard: true,
    })

    const withTopic = resolveReplyFooterParts({
      bot,
      topicTitle: '发布回归核查',
      modelLabel: 'Codex · gpt-5',
      sessionUrl: 'http://127.0.0.1:3980/#session=s1',
    })
    expect(withTopic?.textLabels).toEqual(['📌 发布回归核查', '仅供参考', 'Codex · gpt-5'])
    expect(withTopic?.sessionUrl).toBe('http://127.0.0.1:3980/#session=s1')

    const disabledBot = makeBot({
      replyFooterEnabled: false,
      replyFooterTopicTitle: false,
      dshSessionLinkInCard: false,
    })
    expect(resolveReplyFooterParts({ bot: disabledBot, topicTitle: '不应展示' })).toBeUndefined()
    expect(resolveReplyFooterParts({ bot: disabledBot })).toBeUndefined()
  })

  it('inherits and overrides replyFooterTopicTitle and topicStatusReaction from bot to group', () => {
    const botOn = makeBot({ replyFooterTopicTitle: true, topicStatusReaction: true })
    const botOff = makeBot({ replyFooterTopicTitle: false, topicStatusReaction: false })
    const groupInherit = LarkGroupConfigSchema.parse({
      key: 'bot_demo:oc_team',
      botId: 'bot_demo',
      chatId: 'oc_team',
    })
    const groupOff = LarkGroupConfigSchema.parse({
      key: 'bot_demo:oc_team',
      botId: 'bot_demo',
      chatId: 'oc_team',
      replyFooterTopicTitle: 'off',
      topicStatusReaction: 'off',
    })
    const groupOn = LarkGroupConfigSchema.parse({
      key: 'bot_demo:oc_team',
      botId: 'bot_demo',
      chatId: 'oc_team',
      replyFooterTopicTitle: 'on',
      topicStatusReaction: 'on',
    })

    expect(resolveEffectiveCardBot(botOn, groupInherit).replyFooterTopicTitle).toBe(true)
    expect(resolveEffectiveCardBot(botOn, groupOff).replyFooterTopicTitle).toBe(false)
    expect(resolveEffectiveCardBot(botOff, groupOn).replyFooterTopicTitle).toBe(true)

    expect(resolveEffectiveTopicStatusReaction(botOn, groupInherit)).toBe(true)
    expect(resolveEffectiveTopicStatusReaction(botOn, groupOff)).toBe(false)
    expect(resolveEffectiveTopicStatusReaction(botOff, groupOn)).toBe(true)
  })
})

describe('topic slash command parsing & active-thread routing', () => {
  it('parses /title, /tasks, /topics, /summary, and /done with unicode args and invisible chars', () => {
    expect(parseSlashCommand('\u200b/title 发布前回归检查\ufeff')).toEqual({
      name: 'title',
      args: '发布前回归检查',
    })
    expect(parseSlashCommand('/tasks 进行中')).toEqual({ name: 'tasks', args: '进行中' })
    expect(parseSlashCommand('/topics waiting')).toEqual({ name: 'topics', args: 'waiting' })
    expect(parseSlashCommand('/summary')).toEqual({ name: 'summary', args: '' })
    expect(parseSlashCommand('/done')).toEqual({ name: 'done', args: '' })
  })

  it('routes bare topic slash commands inside active group threads without requiring @mention', () => {
    const bot = makeBot({ groupAccessMode: 'all_joined', mentionTriggerMode: 'mention_and_active_thread' })
    const msg = makeGroupMessage({
      messageId: 'om_reply_2',
      rootId: 'om_root_1',
      threadId: 'omt_thread_1',
      text: '/title 新短标题',
    })
    const decision = decideLarkRouting(bot, msg, {
      hasActiveSessionForRoute: (key) => key === 'cli_demo:oc_team:om_root_1',
    })
    expect(decision.action).toBe('command')
    if (decision.action === 'command') {
      expect(decision.command).toEqual({ name: 'title', args: '新短标题' })
    }
  })
})

describe('topic list & summary Schema 2.0 cards', () => {
  it('groups /tasks items by status, caps to 15 items, and renders thread/session links', () => {
    const now = 1_700_000_000_000
    const items = Array.from({ length: 18 }, (_, i) => ({
      title: `话题任务 ${i + 1}`,
      status: (i < 6 ? 'active' : i < 10 ? 'waiting' : 'done') as 'active' | 'waiting' | 'done',
      lastActorName: 'Alex',
      updatedAtMs: now - (i + 1) * 60_000,
      threadUrl: `https://applink.feishu.cn/client/thread/open?open_chat_id=oc_team&open_thread_id=omt_${i}&thread_position=-1`,
      sessionUrl: `http://127.0.0.1:3980/#session=s_${i}`,
    }))
    const card = buildTopicListCard({
      counts: { active: 6, waiting: 4, done: 8 },
      items,
      nowMs: now,
      totalMatched: 18,
    }) as {
      schema: string
      header: { title: { content: string } }
      body: { elements: Array<{ tag: string; content?: string }> }
    }

    expect(card.schema).toBe('2.0')
    expect(card.header.title.content).toBe('本群任务清单')
    const allMarkdown = card.body.elements
      .filter((e) => e.tag === 'markdown')
      .map((e) => e.content ?? '')
      .join('\n')
    expect(allMarkdown).toContain('进行中 6 · 待确认 4 · 已完成 8')
    expect(allMarkdown).toContain('**进行中** (6)')
    expect(allMarkdown).toContain('**待确认** (4)')
    expect(allMarkdown).toContain('**近期完成** (5)')
    expect(allMarkdown).toContain('[进入话题]')
    expect(allMarkdown).toContain('[查看会话]')
    expect(allMarkdown).toContain('仅展示最近 15 条')
  })

  it('renders empty state card for /tasks and 3-section redacted recap card for /summary', () => {
    const emptyCard = buildTopicListCard({
      filterLabel: '待确认',
      counts: { active: 1, waiting: 0, done: 2 },
      items: [],
    }) as { body: { elements: Array<{ content?: string }> } }
    expect(emptyCard.body.elements.map((e) => e.content ?? '').join('\n')).toContain(
      '未找到匹配「待确认」的话题记录',
    )

    const bot = makeBot({ replyFooterTopicTitle: true, dshSessionLinkInCard: true })
    const summaryCard = buildTopicSummaryCard({
      topicTitle: '发布检查',
      status: 'waiting',
      goal: '检查发布脚本，联系 user@example.com',
      progress: '已完成本地构建验证',
      nextSteps: '等待高危命令审批',
      turnCount: 4,
      bot,
      sessionUrl: 'http://127.0.0.1:3980/#session=s_sum',
      threadUrl: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_team&open_thread_id=omt_1&thread_position=-1',
    }) as {
      schema: string
      header: { template: string; title: { content: string } }
      body: { elements: Array<{ content?: string }> }
    }
    expect(summaryCard.schema).toBe('2.0')
    expect(summaryCard.header.template).toBe('orange')
    expect(summaryCard.header.title.content).toContain('话题回顾 · 发布检查')
    const md = summaryCard.body.elements.map((e) => e.content ?? '').join('\n')
    expect(md).toContain('**原始目标**')
    expect(md).toContain('**当前进展**')
    expect(md).toContain('**待办与阻塞**')
    expect(md).not.toContain('user@example.com')
    expect(md).toContain('📌 发布检查')
    expect(md).toContain('[在 WorkMate 接管会话](http://127.0.0.1:3980/#session=s_sum)')
    expect(md).toContain('[进入话题]')
  })
})
