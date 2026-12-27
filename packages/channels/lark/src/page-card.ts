import { createHash } from 'node:crypto'
import type { Client } from '@larksuiteoapi/node-sdk'
import { assertLarkApiResponseOk } from './lark-logger.js'
import { replyRequest } from './lark-contact-request.js'
import type { SendLarkReplyResult } from './lark-transport.js'
import type { CardRecallScope, OutboundMessageContentStore } from './outbound-card-content.js'
import type { LarkBotConfig } from './types.js'
import { pageLinks, pageSidebarUrl, type PageEntry } from './page-entry.js'

export interface PreviewCardReceipt extends SendLarkReplyResult {
  readonly messageId: string
  readonly parentId?: string
  readonly privateBotId?: string
  readonly previewHash: string
}

type ReceiptScope = Pick<PreviewCardReceipt, 'chatId' | 'larkAppId' | 'privateBotId'>
type PageBot = Pick<LarkBotConfig, 'id' | 'larkAppId'>

export function matchesPageBot(receipt: ReceiptScope, bot: PageBot) {
  return !!receipt.chatId && !!bot.larkAppId && receipt.larkAppId === bot.larkAppId &&
    (receipt.privateBotId === undefined || receipt.privateBotId === bot.id)
}

export function pageRecallScope(receipt?: ReceiptScope): CardRecallScope | undefined {
  if (receipt?.chatId) return { chatId: receipt.chatId, botId: receipt.privateBotId }
}

interface CardCheck {
  readonly signal: AbortSignal
  readonly deadlineMs: number
}

export type PageCardCheck = CardCheck & (
  | { action: 'verify'; receipt: PreviewCardReceipt }
  | { action: 'retire'; receipt: PreviewCardReceipt; readonly onDeleteStart?: () => void }
  | { action: 'patch'; receipt: PreviewCardReceipt; card: Record<string, unknown> }
  | { action: 'send'; receipt: Omit<PreviewCardReceipt, 'messageId' | 'previewHash'>; card: Record<string, unknown> }
)

type PlatformMessage = NonNullable<NonNullable<Awaited<ReturnType<Client['im']['message']['get']>>['data']>['items']>[number]
type Fields = Record<string, unknown>
const fields = (v: unknown): Fields | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : undefined

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const previewCardHash = (entry: PageEntry) => digest(pageLinks(entry, 'preview').page)

// Feishu's user_card_content turns open_url behaviors into multi_url and may
// omit false-valued config fields. Compare the actual target, never the title.
function destination(button: Fields | undefined) {
  if (button?.tag !== 'button') return
  if ([button.multi_url, button.url, button.behaviors].filter(value => value !== undefined).length !== 1) return
  const action = Array.isArray(button.behaviors) && button.behaviors.length === 1 ? fields(button.behaviors[0]) : undefined
  if (action && action.type !== 'open_url') return
  const links = fields(button.multi_url ?? button.url ?? action)
  if (!links) return
  const page = links.default_url ?? links.url
  if (typeof page !== 'string' || (links.url !== undefined && links.url !== page) ||
      links.ios_url !== page || links.android_url !== page || typeof links.pc_url !== 'string') return
  const desktop = URL.parse(links.pc_url)
  if (!desktop) return
  const expected = pageSidebarUrl(page)
  desktop.searchParams.sort()
  expected.searchParams.sort()
  return desktop.href === expected.href ? page : undefined
}

function matchesCard(raw: string | undefined, query: PageCardCheck) {
  if (!raw || raw.length > 128 * 1024) return false
  let value: Fields | undefined
  try {
    value = fields(JSON.parse(raw))
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
  const elements = fields(value?.body)?.elements
  if (value?.schema !== '2.0' || !Array.isArray(elements) ||
      fields(value.config)?.enable_forward === true || fields(value.config)?.update_multi === false) return false
  if (!('card' in query)) {
    const url = destination(fields(elements[0]))
    return elements.length === 1 && !!url && digest(url) === query.receipt.previewHash
  }
  // For an uncertain send, matching prose alone is ambiguous. Require the exact
  // version nonce on the first element as well as all of the rendered content.
  const expected = fields(query.card.body)?.elements
  if (!Array.isArray(expected) || expected.length !== elements.length || !expected[0]?.element_id) return false
  return expected.every((item, index) => {
    const actual = fields(elements[index])
    if (!actual || item.tag !== actual.tag || (item.element_id && item.element_id !== actual.element_id)) return false
    if (item.tag === 'button') {
      const page = destination(item)
      return !!page && page === destination(actual)
    }
    if (item.tag === 'hr') return true
    return item.tag === 'markdown' && item.content === actual.content
  })
}

function matchesSource(item: PlatformMessage, query: PageCardCheck, botOpenId?: string) {
  const { receipt } = query
  const sender = item.sender
  if (!item.message_id || item.deleted || item.msg_type !== 'interactive' || item.chat_id !== receipt.chatId ||
      !sender || (sender.sender_type !== 'app' && sender.sender_type !== 'bot')) return false
  if (sender.id_type === 'app_id' ? sender.id !== receipt.larkAppId :
    sender.id_type !== 'open_id' || !botOpenId || sender.id !== botOpenId) return false
  if (query.action !== 'send' && (item.message_id !== query.receipt.messageId ||
      (item.root_id || undefined) !== (receipt.rootId || undefined))) return false
  if (receipt.threadId && item.thread_id !== receipt.threadId) return false
  if (query.action !== 'send' && !receipt.threadId && item.thread_id) return false
  return (item.parent_id || undefined) === (receipt.parentId || undefined)
}

function confirmDeletion(result: unknown, receipt: PreviewCardReceipt) {
  assertLarkApiResponseOk(result, '预览入口撤销')
  const response = fields(result)
  if (!response || !Object.hasOwn(response, 'code') || response.code !== 0) throw Error('预览入口撤销未确认')
  if (response.data === undefined) return
  const data = fields(response.data)
  const expected = { message_id: receipt.messageId, chat_id: receipt.chatId, deleted: true }
  if (!data || Object.entries(expected).some(([key, value]) => key in data && data[key] !== value)) {
    throw Error('预览入口撤销回执与原消息不一致')
  }
}

// Read the original SDK payload directly. Public history deliberately strips
// capability URLs and may replace a platform placeholder from a local cache.
export async function pageCardReceipt(
  client: Client, bot: PageBot, botOpenId: string | undefined, query: PageCardCheck,
  store: Pick<OutboundMessageContentStore, 'isRecalled'>,
): Promise<SendLarkReplyResult | undefined> {
  const { signal, deadlineMs, receipt } = query
  const check = () => {
    signal.throwIfAborted()
    if (!Number.isFinite(deadlineMs) || deadlineMs <= Date.now()) throw Error('交互页卡片核验超时')
  }
  check()
  if (!matchesPageBot(receipt, bot)) return
  const scope = pageRecallScope(receipt)
  const recalled = (id: string) => store.isRecalled(id, scope)
  return replyRequest.run({ signal, deadlineMs }, async () => {
    const params = { card_msg_content_type: 'user_card_content' }
    const res = query.action === 'send'
      ? await client.im.message.list({ params: { ...params, container_id_type: receipt.threadId ? 'thread' : 'chat',
        container_id: receipt.threadId || receipt.chatId!, sort_type: 'ByCreateTimeDesc', page_size: 20 } })
      : await client.im.message.get({ params, path: { message_id: query.receipt.messageId } })
    check()
    assertLarkApiResponseOk(res, '预览入口核实')
    const items = res.data?.items
    if (res.code !== 0 || !Array.isArray(items) || items.length > (query.action === 'send' ? 20 : 1)) return
    if (query.action !== 'send' && items[0]?.message_id === query.receipt.messageId &&
        (items[0].deleted || recalled(query.receipt.messageId))) {
      throw Object.assign(Error('预览卡已撤回'), { code: 230006 })
    }
    const matches = items.filter(item => matchesSource(item, query, botOpenId) && matchesCard(item.body?.content, query))
    const item = matches[0]
    if (matches.length !== 1 || !item?.message_id || recalled(item.message_id)) return
    if (query.action === 'retire') {
      check()
      // Recalls during GET are external. Only a verified DELETE may have an early echo.
      query.onDeleteStart?.()
      check()
      if (recalled(item.message_id)) throw Object.assign(Error('预览卡已撤回'), { code: 230006 })
      const removed = await client.im.message.delete({ path: { message_id: item.message_id } })
      check()
      confirmDeletion(removed, query.receipt)
    }
    return { messageId: item.message_id, rootId: item.root_id, threadId: item.thread_id,
      chatId: item.chat_id, larkAppId: bot.larkAppId }
  })
}
