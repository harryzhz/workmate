import { describe, expect, it } from 'vitest'
import {
  LIVE_TOPIC_BOARD_CARD_MAX_BYTES,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  buildLiveTopicBoardCard,
  buildTopicListCard,
  parseSlashCommand,
  resolveEffectiveTopicBoardEnabled,
  resolveEffectiveTopicChatTabEnabled,
  type LiveTopicBoardCardItem,
} from '../src/index.js'
import { pinLarkMessage, unpinLarkMessage, updateLarkChatTab } from '../src/lark-chat-surface.js'
import { assertLarkApiResponseOk } from '../src/lark-logger.js'
import { normalizeCardAction } from '../src/lark-transport-events.js'

function makeItem(
  index: number,
  status: LiveTopicBoardCardItem['status'],
  overrides: Partial<LiveTopicBoardCardItem> = {},
): LiveTopicBoardCardItem {
  return {
    topicAnchor: `om_anchor_${status}_${index}`,
    title: `话题任务 ${status} #${index}`,
    status,
    ownerName: 'BuilderBot',
    lastActorName: 'Alex',
    updatedAtMs: 1_700_000_000_000 - index * 60_000,
    turnCount: 3,
    threadUrl: `https://applink.feishu.cn/client/message/link/open?chat_id=oc_demo&thread_id=omt_${index}`,
    sessionUrl: `https://workmate.example.com/api/workmate/open?session=sess_${index}&ticket=tok_${index}`,
    ...overrides,
  }
}

describe('Chat Tab update receipts', () => {
  const input = { tabId: 'original', tabName: 'Tasks', url: 'https://example.com/tasks?ticket=new' }
  const target = { tab_id: input.tabId, tab_type: 'url', tab_content: { url: input.url } }
  const stale = { ...target, tab_content: { url: 'https://example.com/tasks?ticket=old' } }
  const other = { ...target, tab_id: 'other' }

  function update(rows?: unknown[], code = 0) {
    const client = {
      im: { chatTab: { updateTabs: async () => ({ code, data: { chat_tabs: rows } }) } },
    } as unknown as Parameters<typeof updateLarkChatTab>[0]
    return updateLarkChatTab(client, assertLarkApiResponseOk, 'oc_team', input)
  }

  it.each([
    ['original ID with the old URL', [stale]],
    ['another ID with the old URL', [{ ...stale, tab_id: 'other' }]],
    ['another ID with the target URL', [other]],
    ['ID and URL on separate rows', [stale, other]],
    ['missing ID', [{ ...target, tab_id: '' }]],
    ['missing URL', [{ ...target, tab_content: {} }]],
    ['a different tab type', [{ ...target, tab_type: 'doc' }]],
  ] as const)('rejects %s without exposing either link', async (_, rows) => {
    await expect(update([...rows])).rejects.toThrow(/^飞书返回的标签页或链接与更新目标不一致$/)
  })

  it('selects a matching row even after partial matches and checks the API status first', async () => {
    await expect(update([stale, other, target])).resolves.toMatchObject({ tabId: input.tabId, url: input.url })
    await expect(update([target], 99991672)).rejects.toMatchObject({ code: 99991672 })
  })

  it('distinguishes an empty response from a contradictory receipt', async () => {
    await expect(update([])).resolves.toBeUndefined()
    await expect(update()).resolves.toBeUndefined()
  })
})

describe('Phase 2 topic board cards, config resolution & slash commands', () => {
  it('defaults topicBoardEnabled and topicChatTabEnabled to false and resolves group overrides', () => {
    const bot = LarkBotConfigSchema.parse({
      id: 'bot_1',
      name: 'Demo Bot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: '/tmp',
    })
    expect(bot.topicBoardEnabled).toBe(false)
    expect(bot.topicChatTabEnabled).toBe(false)
    expect(resolveEffectiveTopicBoardEnabled(bot)).toBe(false)
    expect(resolveEffectiveTopicChatTabEnabled(bot)).toBe(false)

    const groupInherit = LarkGroupConfigSchema.parse({
      key: 'bot_1:oc_chat',
      botId: 'bot_1',
      chatId: 'oc_chat',
    })
    expect(groupInherit.topicBoardEnabled).toBe('inherit')
    expect(groupInherit.topicChatTabEnabled).toBe('inherit')
    expect(resolveEffectiveTopicBoardEnabled(bot, groupInherit)).toBe(false)
    expect(resolveEffectiveTopicChatTabEnabled(bot, groupInherit)).toBe(false)

    const groupOn = LarkGroupConfigSchema.parse({
      key: 'bot_1:oc_chat',
      botId: 'bot_1',
      chatId: 'oc_chat',
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })
    expect(resolveEffectiveTopicBoardEnabled(bot, groupOn)).toBe(true)
    expect(resolveEffectiveTopicChatTabEnabled(bot, groupOn)).toBe(true)

    const botOn = { ...bot, topicBoardEnabled: true, topicChatTabEnabled: true }
    const groupOff = LarkGroupConfigSchema.parse({
      key: 'bot_1:oc_chat',
      botId: 'bot_1',
      chatId: 'oc_chat',
      topicBoardEnabled: 'off',
      topicChatTabEnabled: 'off',
    })
    expect(resolveEffectiveTopicBoardEnabled(botOn, groupInherit)).toBe(true)
    expect(resolveEffectiveTopicChatTabEnabled(botOn, groupInherit)).toBe(true)
    expect(resolveEffectiveTopicBoardEnabled(botOn, groupOff)).toBe(false)
    expect(resolveEffectiveTopicChatTabEnabled(botOn, groupOff)).toBe(false)
  })

  it('parses /board and /tasks pin|unpin|tab|untab slash commands', () => {
    expect(parseSlashCommand('/board')).toEqual({ name: 'board', args: '' })
    expect(parseSlashCommand('/tasks pin')).toEqual({ name: 'tasks', args: 'pin' })
    expect(parseSlashCommand('/tasks unpin')).toEqual({ name: 'tasks', args: 'unpin' })
    expect(parseSlashCommand('/tasks tab')).toEqual({ name: 'tasks', args: 'tab' })
    expect(parseSlashCommand('/tasks untab')).toEqual({ name: 'tasks', args: 'untab' })
  })

  it.each([undefined, 'om_other', 'om_board'])('requires a Pin receipt for the actual card (%s)', async (id) => {
    const client = {
      im: { pin: { create: async () => ({ code: 0, data: { pin: { message_id: id } } }) } },
    } as unknown as Parameters<typeof pinLarkMessage>[0]
    const result = pinLarkMessage(client, () => {}, 'om_board')
    if (id === 'om_board') await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toThrow('未确认')
  })

  it('requires an explicit success when removing a Pin by message ID', async () => {
    let confirmed = false
    const client = {
      im: { pin: { delete: async ({ path }: { path: { message_id: string } }) => {
        expect(path.message_id).toBe('om_board')
        return confirmed ? { code: 0 } : {}
      } } },
    } as unknown as Parameters<typeof unpinLarkMessage>[0]
    await expect(unpinLarkMessage(client, () => {}, 'om_board')).rejects.toThrow('未确认')
    confirmed = true
    await expect(unpinLarkMessage(client, () => {}, 'om_board')).resolves.toBeUndefined()
  })

  it('extracts open_chat_id into CardActionEvent.chatId', () => {
    const normalized = normalizeCardAction(
      {
        operator: { open_id: 'ou_user_1' },
        action: { value: { kind: 'topic_board', op: 'refresh', chatId: 'oc_group_1' } },
        context: { open_message_id: 'om_board_1', open_chat_id: 'oc_group_1' },
      },
      { botId: 'bot_1', larkAppId: 'cli_demo' },
    )
    expect(normalized?.chatId).toBe('oc_group_1')
    expect(normalized?.messageId).toBe('om_board_1')
    expect(normalized?.operatorOpenId).toBe('ou_user_1')
  })

  it('builds a Schema 2.0 live topic board card with grouped rows, action buttons, and optional full board link', () => {
    const openItems = [
      makeItem(1, 'active'),
      makeItem(2, 'waiting'),
    ]
    const doneItems = [makeItem(3, 'done')]

    const card = buildLiveTopicBoardCard({
      chatId: 'oc_demo',
      counts: { active: 1, waiting: 1, done: 1 },
      openItems,
      doneItems,
      boardUrl: 'https://workmate.example.com/workmate/chat-board?chat=oc_demo&ticket=abc',
      nowMs: 1_700_000_060_000,
    })

    expect(card.schema).toBe('2.0')
    const serialized = JSON.stringify(card)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(LIVE_TOPIC_BOARD_CARD_MAX_BYTES)
    expect(serialized).toContain('本群任务看板')
    expect(serialized).toContain('进行中 1 · 待确认 1 · 已完成 1')
    expect(serialized).toContain('"op":"mark_done"')
    expect(serialized).toContain('"op":"reopen"')
    expect(serialized).toContain('"op":"refresh"')
    expect(serialized).toContain('打开完整看板')
    expect(serialized).toContain('https://workmate.example.com/workmate/chat-board?chat=oc_demo&ticket=abc')

    const withoutBoardUrl = buildLiveTopicBoardCard({
      chatId: 'oc_demo',
      counts: { active: 0, waiting: 0, done: 0 },
      openItems: [],
      doneItems: [],
      nowMs: 1_700_000_060_000,
    })
    expect(JSON.stringify(withoutBoardUrl)).not.toContain('打开完整看板')
    expect(JSON.stringify(withoutBoardUrl)).toContain('刷新看板')
  })

  it('keeps exceptions and uncertain history separate in task lists and Pin cards', () => {
    const counts = { active: 0, waiting: 0, done: 0, failed: 2, unverified: 7 }
    const items = [makeItem(1, 'failed'), makeItem(2, 'unverified')]
    const list = buildTopicListCard({ counts, items, totalMatched: 9 })
    const pin = buildLiveTopicBoardCard({ counts, chatId: 'oc_demo', openItems: items, doneItems: [] })
    for (const card of [list, pin]) {
      const serialized = JSON.stringify(card)
      expect(serialized).toContain('进行中 0 · 待确认 0 · 已完成 0 · 异常 2 · 待核实 7')
      expect(serialized).toContain('**异常** (1)')
      expect(serialized).toContain('**待核实** (1)')
      for (const item of items) expect(serialized).toContain(item.title)
    }
    expect(JSON.stringify(list)).toContain('failed|unverified')
    expect(JSON.stringify(pin)).toContain('"op":"mark_done"')
    expect(JSON.stringify(pin)).not.toContain('"op":"reopen"')
  })

  it('shows 40 characters and shortens the final row before dropping its actions under pressure', () => {
    const title = '任务'.repeat(19) + '复核'
    const sessionUrl = 'https://example.com/session/' + 'a'.repeat(3_000)
    const options = {
      chatId: 'oc_demo',
      counts: { active: 1, waiting: 0, done: 0 },
      openItems: [makeItem(1, 'active', { title, sessionUrl })],
      doneItems: [],
      nowMs: 1_700_000_060_000,
    }
    const full = JSON.stringify(buildLiveTopicBoardCard(options))
    expect(full).toContain(`**${title}**`)

    const maxBytes = Buffer.byteLength(full) - 1
    const compact = JSON.stringify(buildLiveTopicBoardCard({ ...options, maxBytes }))
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(maxBytes)
    expect(compact).toContain('…**')
    expect(compact).toContain(sessionUrl)
    expect(compact).toContain('"op":"mark_done"')
  })

  it('enforces the <= 20KB payload guardrail by progressively trimming overflow rows', () => {
    const longUrl = `https://workmate.example.com/api/workmate/open?session=${'s'.repeat(600)}&ticket=${'t'.repeat(400)}`
    const openItems = Array.from({ length: 12 }, (_, idx) =>
      makeItem(idx, idx % 2 === 0 ? 'active' : 'waiting', {
        title: `这是一个非常长的话题标题用于压测飞书卡片字节上限护栏 #${idx} ${'测试'.repeat(20)}`,
        sessionUrl: longUrl,
      }),
    )
    const doneItems = Array.from({ length: 8 }, (_, idx) =>
      makeItem(100 + idx, 'done', {
        title: `近期已完成长标题话题 #${idx} ${'归档'.repeat(20)}`,
        sessionUrl: longUrl,
      }),
    )

    const card = buildLiveTopicBoardCard({
      chatId: 'oc_heavy',
      counts: { active: 6, waiting: 6, done: 8 },
      openItems,
      doneItems,
      boardUrl: 'https://workmate.example.com/workmate/chat-board?chat=oc_heavy&ticket=tok',
    })
    expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThanOrEqual(
      LIVE_TOPIC_BOARD_CARD_MAX_BYTES,
    )

    const tightCard = buildLiveTopicBoardCard({
      chatId: 'oc_heavy',
      counts: { active: 6, waiting: 6, done: 8 },
      openItems,
      doneItems,
      maxBytes: 6_000,
    })
    expect(Buffer.byteLength(JSON.stringify(tightCard), 'utf8')).toBeLessThanOrEqual(6_000)
  })
})
