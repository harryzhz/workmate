import { describe, expect, it, vi } from 'vitest'
import {
  listJoinedLarkChats,
  searchLarkUsersWithDirectory,
  type LarkDirectoryHost,
} from '../src/lark-directory.js'

function directory(list: (request: { params: { page_size: number; page_token?: string } }) => Promise<unknown>) {
  const get = vi.fn(async () => ({ code: 0, data: { items: [], has_more: false } }))
  const host = {
    botId: 'fixture', botName: 'Fixture', larkAppId: 'app',
    client: { im: { chat: { list }, chatMembers: { get } }, request: async () => ({ data: {} }) },
    getBotOpenId: () => 'self', getObservedChatBots: () => undefined,
    rememberChatMembers: vi.fn(), log: vi.fn(),
  } as unknown as LarkDirectoryHost
  return { host, get }
}

describe('joined chat pagination', () => {
  it('continues through empty and short pages and deduplicates repeated chats', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ code: 0, data: { items: [], has_more: true, page_token: 'next' } })
      .mockResolvedValueOnce({ code: 0, data: { items: [{ chat_id: 'first' }], has_more: true, page_token: 'last' } })
      .mockResolvedValueOnce({ code: 0, data: { items: [{ chat_id: 'first' }, { chat_id: 'second' }], has_more: false } })
    const chats = await listJoinedLarkChats(directory(list).host)
    expect(chats.map((chat) => chat.chatId)).toEqual(['first', 'second'])
    expect(list.mock.calls.map(([input]) => input.params.page_token)).toEqual([undefined, 'next', 'last'])
  })

  it.each([
    ['nonzero code', { code: 99991672, data: { items: [], has_more: false } }],
    ['missing status', { data: { items: [], has_more: false } }],
    ['missing data', { code: 0 }],
    ['missing items', { code: 0, data: { has_more: false } }],
    ['missing end flag', { code: 0, data: { items: [] } }],
    ['invalid item', { code: 0, data: { items: [{ chat_id: ' ' }], has_more: false } }],
    ['oversized page', { code: 0, data: { items: Array(101).fill({ chat_id: 'one' }), has_more: false } }],
    ['missing token', { code: 0, data: { items: [], has_more: true } }],
    ['blank token', { code: 0, data: { items: [], has_more: true, page_token: ' ' } }],
  ])('rejects the entire result for %s on a later page', async (_reason, response) => {
    const list = vi.fn()
      .mockResolvedValueOnce({ code: 0, data: { items: [{ chat_id: 'partial' }], has_more: true, page_token: 'more' } })
      .mockResolvedValueOnce(response)
    await expect(listJoinedLarkChats(directory(list).host)).rejects.toThrow()
  })

  it('stops at a non-adjacent token cycle without leaking the token', async () => {
    let i = 0
    const list = vi.fn(async () => ({
      code: 0, data: { items: [], has_more: true, page_token: 'private-cursor-' + (i++ % 2) },
    }))
    const result = listJoinedLarkChats(directory(list).host)
    await expect(result).rejects.toThrow(/循环/)
    await expect(result).rejects.not.toThrow(/private-cursor/)
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('rejects an endless stream of distinct tokens and limits contact search separately', async () => {
    let page = 0
    const list = vi.fn(async () => ({
      code: 0, data: { items: [], has_more: true, page_token: String(++page) },
    }))
    const { host } = directory(list)
    await expect(listJoinedLarkChats(host)).rejects.toThrow(/上限/)
    expect(list).toHaveBeenCalledTimes(100)
    list.mockClear()
    await searchLarkUsersWithDirectory(host, 'fixture')
    expect(list).toHaveBeenCalledTimes(5)
  })

  it('does not scan the entire directory to search just eight groups', async () => {
    const list = vi.fn(async () => ({
      code: 0, data: {
        items: Array.from({ length: 100 }, (_, i) => ({ chat_id: 'chat-' + i })),
        has_more: true, page_token: 'next',
      },
    }))
    const { host, get } = directory(list)
    await searchLarkUsersWithDirectory(host, 'fixture')
    expect(list).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(8)
  })
})
