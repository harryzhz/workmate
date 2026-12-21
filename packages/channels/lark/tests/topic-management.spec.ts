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
    expect(truncated).toBe(longCn.slice(0, 39) + '…')

    expect(deriveHeuristicTopicTitle('', { hasImages: true })).toBe('图片讨论')
    expect(deriveHeuristicTopicTitle('[图片消息]', { hasImages: true })).toBe('图片讨论')
    expect(deriveHeuristicTopicTitle('', { hasImages: false })).toBe('')
  })

  it('distinguishes first questions with the same 22-character prefix through the 40th character', () => {
    const prefix = '核对定时任务在高峰时段的重试记录和消息投递后'
    for (const suffix of ['的延迟通知问题', '的重复通知问题']) {
      const title = prefix + suffix + '，检查是否影响当天排班'
      expect(deriveHeuristicTopicTitle(title)).toBe(title)
      expect(formatFooterTopicTitle(title)).toBe(title)
      // The comma after the distinguishing phrase is too early to end a longer title.
      const longer = title + '和次日值班'
      expect(deriveHeuristicTopicTitle(longer)).toBe(title.slice(0, 39) + '…')
      expect(formatFooterTopicTitle(longer)).toBe(title.slice(0, 39) + '…')
    }
  })

  it('counts ASCII as half width and only prefers a natural break close to the limit', () => {
    const mixed = '任务'.repeat(10) + 'APIv'.repeat(10)
    const nearEnd = '检查'.repeat(18)
    for (const render of [deriveHeuristicTopicTitle, formatFooterTopicTitle]) {
      expect(render(mixed)).toBe(mixed)
      expect(render(mixed + 'X')).toBe(mixed.slice(0, -2) + '…')
      const prefix = '甲'.repeat(35)
      expect(render(prefix + '，重新检查通知状态')).toBe(prefix + '，重新检…')
      expect(render(prefix + 'A，重新检查通知状态')).toBe(prefix + 'A…')
      expect(render(nearEnd + '，再确认通知状态')).toBe(nearEnd + '…')
      expect(render('甲'.repeat(38) + '🌙乙丙')).toBe('甲'.repeat(38) + '🌙…')
    }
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
  it.each(['延迟', '重复'])('retains %s after consecutive separators in first questions and both footers', (word) => {
    const prefix = '甲'.repeat(33) + ' —— '
    const topicTitle = prefix + word + '通知原因复查及处理'
    const expected = prefix + word + '通…'
    expect(deriveHeuristicTopicTitle(topicTitle)).toBe(expected)

    const bot = makeBot({ replyFooterTopicTitle: true, replyFooterEnabled: false })
    const options = { bot, markdown: '已收到', topicTitle }
    expect(JSON.stringify(buildReplyCard(options))).toContain(`📌 ${expected}</font>`)
    expect(JSON.stringify(buildReplyPost(options))).toContain(`> 📌 ${expected}`)
  })

  it('keeps the full title first and the takeover link last in both reply formats', () => {
    const topicTitle = '任务'.repeat(19) + '复核'
    const sessionUrl = 'https://example.com/session'
    const options = {
      bot: makeBot({
        replyFooterEnabled: true,
        replyFooterTopicTitle: true,
        replyFooterModel: true,
        replyFooterSignature: true,
        signature: '示例',
        dshSessionLinkInCard: true,
      }),
      markdown: '已收到',
      modelLabel: 'Demo',
      sessionUrl,
      topicTitle,
    }
    const labels = `📌 ${topicTitle} · 示例 · Demo · `
    const link = `[在 WorkMate 接管会话](${sessionUrl})`
    expect(JSON.stringify(buildReplyCard(options))).toContain(`<font color='grey'>${labels}</font>${link}`)
    expect(JSON.stringify(buildReplyPost(options))).toContain(`> ${labels}${link}`)
  })

  it('redacts sensitive text in the newly visible suffix before truncation', () => {
    const raw = '任务'.repeat(12) + ' Bearer demo_value'
    const redacted = '任务'.repeat(12) + ' Bearer [REDACTED]'
    expect(deriveHeuristicTopicTitle(raw)).toBe(redacted)
    for (const build of [buildReplyCard, buildReplyPost]) {
      const reply = JSON.stringify(build({ bot: makeBot(), markdown: '已收到', topicTitle: raw }))
      expect(reply).toContain(`📌 ${redacted}`)
      expect(reply).not.toContain('demo_value')
    }
  })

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
  it('uses the full mixed-script title in a recap footer without widening the header', () => {
    const topicTitle = '任务'.repeat(10) + 'APIv'.repeat(10)
    const recap = buildTopicSummaryCard({
      bot: makeBot(),
      topicTitle: `「${topicTitle}」`,
      status: 'active',
      goal: '检查接口',
      progress: '已开始',
      nextSteps: '复核',
    })
    expect(JSON.stringify(recap.header)).toContain('话题回顾 · ' + topicTitle.slice(0, 39) + '…')
    expect(JSON.stringify(recap.body)).toContain(`📌 ${topicTitle}`)
  })

  it('groups /tasks items by status, caps to 15 items, and renders thread/session links', () => {
    const now = 1_700_000_000_000
    const fullTitle = '任务'.repeat(19) + '复核'
    const items = Array.from({ length: 18 }, (_, i) => ({
      title: i === 0 ? fullTitle : `话题任务 ${i + 1}`,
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
    expect(allMarkdown).toContain(`**${fullTitle}**`)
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
