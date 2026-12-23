import { describe, expect, it, vi } from 'vitest'
import {
  LIVE_TOPIC_BOARD_CARD_MAX_BYTES,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  buildLiveTopicBoardCard,
  parseSlashCommand,
  resolveEffectiveTopicBoardEnabled,
  resolveEffectiveTopicChatTabEnabled,
  type LiveTopicBoardCardItem,
} from '../src/index.js'
import { createLarkChatTab, deleteLarkChatTabs, LarkTabReceiptError, listLarkChatTabs, updateLarkChatTab, pinLarkMessage, unpinLarkMessage } from '../src/lark-chat-surface.js'
import { normalizeCardAction } from '../src/lark-transport-events.js'

function makeItem(
  index: number,
  status: 'active' | 'waiting' | 'done',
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

describe('Feishu URL tabs', () => {
  const path = { chat_id: 'oc_team' }
  const url = 'https://board.example.org/workmate/chat-board?chat=oc_team'
  const raw = { tab_name: '任务看板', tab_id: 'demo', tab_type: 'url', tab_content: { url } }
  const embedded = { ...raw, tab_config: { is_built_in: true } }
  const ok = () => {}

  it('passes and reads the embedded setting on create, update and list, without changing unrelated defaults', async () => {
    const reply = { code: 0, data: { chat_tabs: [embedded] } }
    const create = vi.fn(async () => reply)
    const updateTabs = vi.fn(async () => reply)
    const listTabs = vi.fn(async () => ({ code: 0, data: { chat_tabs: [
      embedded, { ...raw, tab_id: 'old', tab_config: { is_built_in: false } }, { ...raw, tab_id: 'unknown' },
    ] } }))
    const client = { im: { chatTab: { create, updateTabs, listTabs } } } as unknown as Parameters<typeof listLarkChatTabs>[0]
    const target = { tabName: raw.tab_name, url, isBuiltIn: true }
    expect(await createLarkChatTab(client, ok, path.chat_id, target)).toMatchObject(target)
    const { tab_id, ...input } = embedded
    expect(create).toHaveBeenCalledWith({ path, data: { chat_tabs: [input] } })
    expect(await updateLarkChatTab(client, ok, path.chat_id, { ...target, tabId: tab_id })).toMatchObject(target)
    expect(updateTabs).toHaveBeenCalledWith({ path, data: { chat_tabs: [embedded] } })
    expect((await listLarkChatTabs(client, ok, path.chat_id)).map((t) => t.isBuiltIn)).toEqual([true, false, undefined])
    await createLarkChatTab(client, ok, path.chat_id, { tabName: '其他', url })
    expect(create).toHaveBeenLastCalledWith({ path, data: { chat_tabs: [
      { tab_name: '其他', tab_type: 'url', tab_content: { url } },
    ] } })
  })

  it('never selects the first of multiple matching create receipts', async () => {
    const create = vi.fn(async () => ({ code: 0, data: { chat_tabs: [embedded, { ...embedded, tab_id: 'other' }] } }))
    const client = { im: { chatTab: { create } } } as unknown as Parameters<typeof createLarkChatTab>[0]
    await expect(createLarkChatTab(client, ok, path.chat_id, { tabName: raw.tab_name, url })).rejects.toThrow('多个')
  })

  it.each([null, { ...embedded, tab_id: 10 }, { ...embedded, tab_content: { url: 42 } }])(
    'preserves an accepted creation even when parsing %j fails', async entry => {
      const create = async () => ({ code: 0, data: { chat_tabs: [entry] } })
      const client = { im: { chatTab: { create } } } as unknown as Parameters<typeof createLarkChatTab>[0]
      await expect(createLarkChatTab(client, ok, path.chat_id, { tabName: raw.tab_name, url }))
        .rejects.toBeInstanceOf(LarkTabReceiptError)
    },
  )

  it.each([undefined, {}, { code: '0' }, { code: 232001 }])('requires an explicit deletion acknowledgement for %j', async reply => {
    const deleteTabs = async () => reply
    const client = { im: { chatTab: { deleteTabs } } } as unknown as Parameters<typeof deleteLarkChatTabs>[0]
    await expect(deleteLarkChatTabs(client, ok, path.chat_id, ['demo'])).rejects.toThrow('未确认')
  })

  it.each([{ code: 0, data: {} }, { data: { chat_tabs: [] } }, { code: 0, data: { chat_tabs: [{}] } }])(
    'does not treat an invalid list response as an empty read %j', async reply => {
      const client = { im: { chatTab: { listTabs: async () => reply } } } as unknown as Parameters<typeof listLarkChatTabs>[0]
      await expect(listLarkChatTabs(client, ok, path.chat_id)).rejects.toThrow('标签页')
    },
  )
})
