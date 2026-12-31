import type * as lark from '@larksuiteoapi/node-sdk'

export interface LarkChatTab {
  readonly tabId: string
  readonly tabName: string
  readonly tabType: string
  readonly url?: string
}

export interface CreateLarkChatTabInput {
  readonly tabName: string
  readonly url: string
}

export interface UpdateLarkChatTabInput {
  readonly tabId: string
  readonly tabName: string
  readonly url: string
}

export type LarkApiErrorAssert = (res: unknown, action: string) => void

interface RawChatTabItem {
  readonly tab_id?: string
  readonly tab_name?: string
  readonly tab_type?: string
  readonly tab_content?: {
    readonly url?: string
  }
}

function mapChatTab(raw: RawChatTabItem | undefined): LarkChatTab | undefined {
  const tabId = raw?.tab_id?.trim()
  if (!tabId) return undefined
  const tabName = raw?.tab_name?.trim() ?? ''
  const tabType = raw?.tab_type?.trim() ?? ''
  const url = raw?.tab_content?.url?.trim() || undefined
  return {
    tabId,
    tabName,
    tabType,
    ...(url ? { url } : {}),
  }
}

function mapChatTabs(items: readonly RawChatTabItem[] | undefined): LarkChatTab[] {
  const result: LarkChatTab[] = []
  for (const item of items ?? []) {
    const mapped = mapChatTab(item)
    if (mapped) result.push(mapped)
  }
  return result
}

export async function pinLarkMessage(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  messageId: string,
): Promise<void> {
  const cleanId = messageId.trim()
  if (!cleanId) throw new Error('messageId is required')
  const res = await client.im.pin.create({ data: { message_id: cleanId } })
  assertOk(res, 'pinMessage')
  if (res?.data?.pin?.message_id !== cleanId) {
    throw new Error('飞书未确认该消息的 Pin 状态')
  }
}

export async function unpinLarkMessage(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  messageId: string,
): Promise<void> {
  const cleanId = messageId.trim()
  if (!cleanId) throw new Error('messageId is required')
  const res = await client.im.pin.delete({ path: { message_id: cleanId } })
  assertOk(res, 'unpinMessage')
  if (res?.code !== 0) throw new Error('飞书未确认取消该消息的 Pin')
}

export async function putLarkChatTopNotice(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  chatId: string,
  messageId: string,
): Promise<void> {
  const cleanChat = chatId.trim()
  const cleanMsg = messageId.trim()
  if (!cleanChat || !cleanMsg) throw new Error('chatId and messageId are required')
  const res = await client.im.chatTopNotice.putTopNotice({
    path: { chat_id: cleanChat },
    data: {
      chat_top_notice: [{ action_type: '1', message_id: cleanMsg }],
    },
  })
  assertOk(res, 'putChatTopNotice')
}

export async function listLarkChatTabs(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  chatId: string,
): Promise<LarkChatTab[]> {
  const cleanChat = chatId.trim()
  if (!cleanChat) return []
  const res = await client.im.chatTab.listTabs({ path: { chat_id: cleanChat } })
  assertOk(res, 'listChatTabs')
  return mapChatTabs(res?.data?.chat_tabs)
}

export async function createLarkChatTab(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  chatId: string,
  input: CreateLarkChatTabInput,
): Promise<LarkChatTab | undefined> {
  const cleanChat = chatId.trim()
  const cleanName = input.tabName.trim()
  const cleanUrl = input.url.trim()
  if (!cleanChat || !cleanName || !cleanUrl) {
    throw new Error('chatId, tabName, and url are required')
  }
  const res = await client.im.chatTab.create({
    path: { chat_id: cleanChat },
    data: {
      chat_tabs: [
        {
          tab_name: cleanName,
          tab_type: 'url',
          tab_content: { url: cleanUrl },
        },
      ],
    },
  })
  assertOk(res, 'createChatTab')
  const tabs = mapChatTabs(res?.data?.chat_tabs)
  return (
    tabs.find((t) => t.tabType === 'url' && t.url === cleanUrl) ??
    tabs.find((t) => t.tabType === 'url' && t.tabName === cleanName) ??
    tabs.at(-1)
  )
}

export function findUpdatedChatTab(tabs: readonly LarkChatTab[], tabId: string, url: string): LarkChatTab | undefined {
  return tabs.find(t => t.tabType === 'url' && t.tabId === tabId && t.url === url)
}

export async function updateLarkChatTab(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  chatId: string,
  input: UpdateLarkChatTabInput,
): Promise<LarkChatTab | undefined> {
  const cleanChat = chatId.trim()
  const cleanTabId = input.tabId.trim()
  const cleanName = input.tabName.trim()
  const cleanUrl = input.url.trim()
  if (!cleanChat || !cleanTabId || !cleanName || !cleanUrl) {
    throw new Error('chatId, tabId, tabName, and url are required')
  }
  const res = await client.im.chatTab.updateTabs({
    path: { chat_id: cleanChat },
    data: {
      chat_tabs: [
        {
          tab_id: cleanTabId,
          tab_name: cleanName,
          tab_type: 'url',
          tab_content: { url: cleanUrl },
        },
      ],
    },
  })
  assertOk(res, 'updateChatTab')
  const rows = res?.data?.chat_tabs
  // Only an absent receipt permits a read-back. Mapping can drop rows without an ID.
  if (!rows?.length) return undefined
  const updated = findUpdatedChatTab(mapChatTabs(rows), cleanTabId, cleanUrl)
  if (!updated) throw new Error('飞书返回的标签页或链接与更新目标不一致')
  return updated
}

export async function deleteLarkChatTabs(
  client: lark.Client,
  assertOk: LarkApiErrorAssert,
  chatId: string,
  tabIds: readonly string[],
): Promise<void> {
  const cleanChat = chatId.trim()
  const cleanIds = tabIds.map((id) => id.trim()).filter(Boolean)
  if (!cleanChat || cleanIds.length === 0) return
  const res = await client.im.chatTab.deleteTabs({
    path: { chat_id: cleanChat },
    data: { tab_ids: cleanIds },
  })
  assertOk(res, 'deleteChatTabs')
}
