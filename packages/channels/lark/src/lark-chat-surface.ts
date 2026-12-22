import type * as lark from '@larksuiteoapi/node-sdk'

export interface LarkChatTab {
  readonly tabId: string
  readonly tabName: string
  readonly tabType: string
  readonly url?: string
  readonly isBuiltIn?: boolean
}

export interface CreateLarkChatTabInput {
  readonly tabName: string
  readonly url: string
  readonly isBuiltIn?: boolean
}

export interface UpdateLarkChatTabInput extends CreateLarkChatTabInput {
  readonly tabId: string
}

export type LarkApiErrorAssert = (res: unknown, action: string) => void

interface RawChatTabItem {
  readonly tab_id?: string
  readonly tab_name?: string
  readonly tab_type?: string
  readonly tab_config?: { readonly is_built_in?: boolean }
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
    ...(typeof raw?.tab_config?.is_built_in === 'boolean' ? { isBuiltIn: raw.tab_config.is_built_in } : {}),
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
  if (!Array.isArray(res?.data?.chat_tabs)) throw new Error('飞书未返回群标签页列表')
  if (res.data.chat_tabs.some((tab) => tab.tab_type === 'url' && (!tab.tab_id?.trim() || !tab.tab_content?.url?.trim()))) {
    throw new Error('飞书返回的网页标签页信息不完整，请稍后重试')
  }
  return mapChatTabs(res.data.chat_tabs)
}

function urlTab(input: CreateLarkChatTabInput) {
  return {
    tab_name: input.tabName.trim(),
    tab_type: 'url' as const,
    tab_content: { url: input.url.trim() },
    ...(input.isBuiltIn !== undefined ? { tab_config: { is_built_in: input.isBuiltIn } } : {}),
  }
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
    data: { chat_tabs: [urlTab(input)] },
  })
  assertOk(res, 'createChatTab')
  const matches = res?.data?.chat_tabs?.filter(t =>
    t.tab_type === 'url' && t.tab_content?.url?.trim() === cleanUrl) ?? []
  if (matches.length > 1) throw new Error('飞书创建回执包含多个匹配的标签页，请核对后重试')
  return mapChatTab(matches[0])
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
    data: { chat_tabs: [{ tab_id: cleanTabId, ...urlTab(input) }] },
  })
  assertOk(res, 'updateChatTab')
  const tabs = mapChatTabs(res?.data?.chat_tabs)
  return tabs.find((t) => t.tabId === cleanTabId)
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
