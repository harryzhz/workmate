import { stripCapabilityLinks } from './capability-links.js'
import { replyRequest } from './lark-contact-request.js'
import { pageRecallScope, type PreviewCardReceipt } from './page-card.js'
import { matchesCardRecall, type CardRecallScope, type OutboundMessageContentStore } from './outbound-card-content.js'

export interface CardPatchOptions {
  /** Do not persist sensitive content for chat history backfill. */
  readonly privateCard?: boolean
  readonly throwOnError?: boolean
  readonly signal?: AbortSignal
  readonly httpDeadlineMs?: number
  readonly pageReceipt?: PreviewCardReceipt
}

// Multiple transports can share the same cache. A newer PATCH or a recall
// invalidates any outstanding writer for the same message.
interface PendingCard { update: AbortController; scope?: CardRecallScope }
const updates = new WeakMap<OutboundMessageContentStore, Map<string, PendingCard>>()
const MAX_PENDING = 500

export function recallCard(store: OutboundMessageContentStore, id: string, bot: string, chat: string,
  source?: 'confirmed-delete') {
  const writer = updates.get(store)?.get(id)
  if (writer && matchesCardRecall(writer.scope, bot, chat)) writer.update.abort(new Error('卡片已撤回'))
  if (source) store.recall(id, bot, chat, source)
  else store.recall(id, bot, chat)
}

function checkReceipt(result: unknown, id: string, options: CardPatchOptions): void {
  const page = options.pageReceipt
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.hasOwn(result, 'code') ||
      !('code' in result) || !Number.isSafeInteger(result.code)) {
    throw new Error('patchMessageCard: 未收到有效业务回执')
  }
  if (result.code === 0) {
    const data = 'data' in result ? result.data : undefined
    if ((!page && !options.privateCard) || data === undefined) return
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('卡片更新回执格式无效')
    const expected = {
      message_id: id, msg_type: 'interactive', deleted: false,
      ...(page ? { chat_id: page.chatId, root_id: page.rootId, thread_id: page.threadId, parent_id: page.parentId } : {}),
    }
    for (const [key, value] of Object.entries(expected)) {
      if (key in data && Reflect.get(data, key) !== value) throw Error('卡片更新回执与原消息不一致')
    }
    return
  }
  const msg = 'msg' in result && typeof result.msg === 'string' && result.msg.trim()
    ? stripCapabilityLinks(result.msg.trim()) : 'patchMessageCard failed'
  throw Object.assign(new Error(msg), { code: result.code, msg })
}

export async function confirmCardPatch(
  store: OutboundMessageContentStore,
  id: string,
  options: CardPatchOptions,
  send: () => Promise<unknown>,
  commit: () => void,
): Promise<void> {
  const deadlineMs = options.httpDeadlineMs ?? Date.now() + 60_000
  if (!Number.isFinite(deadlineMs) || deadlineMs <= Date.now()) throw Error('卡片更新请求已超时')
  const update = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, update.signal]) : update.signal
  signal.throwIfAborted()
  const scope = pageRecallScope(options.pageReceipt)
  if (store.isRecalled(id, scope)) throw Object.assign(new Error('卡片已撤回'), { code: 230006 })

  const pending = updates.get(store) ?? new Map<string, PendingCard>()
  updates.set(store, pending)
  if (pending.size >= MAX_PENDING && !pending.has(id)) throw Error('待确认卡片更新过多')
  pending.get(id)?.update.abort(new Error('卡片已有更新请求'))
  pending.set(id, { update, scope })
  const timer = setTimeout(() => update.abort(new Error('卡片更新请求已超时')), deadlineMs - Date.now())
  timer.unref?.()
  let onAbort: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const request = { signal, deadlineMs, ...(options.privateCard ? { sensitive: true as const } : {}) }
    const result = await Promise.race([replyRequest.run(request, send), aborted])
    signal.throwIfAborted()
    if (Date.now() >= deadlineMs) throw Error('卡片更新请求已超时')
    checkReceipt(result, id, options)
    if (store.isRecalled(id, scope)) throw Error('卡片更新回执已失效')
    commit()
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort!)
    if (pending.get(id)?.update === update) pending.delete(id)
  }
}
