import type { LarkBotConfig, LarkContactRequest } from '@workmate/channel-lark'
import type { RuntimeCatalog, RuntimeSubscriptionQuotasPayload } from './runtime-catalog.js'
import type { SlashCommandHost, SlashCommandInput } from './slash-commands.js'
import { buildUsageCard } from './usage-card.js'

const QUERY_TIMEOUT_MS = 120_000
const DELIVERY_TIMEOUT_MS = 15_000
const PRIVATE_FAILURE = '未收到私聊卡片的发送或更新确认，请稍后重试 /usage。'

function authorized(bot: LarkBotConfig | undefined, input: SlashCommandInput): boolean {
  const id = input.senderOpenId
  return !!bot?.enabled && bot.larkAppId === input.bot.larkAppId &&
    (input.chatType === 'group' || (input.chatType === 'p2p' && bot.p2pEnabled)) &&
    input.senderType === 'user' && !!id && id.trim() === id && Array.isArray(bot.adminUsers) && bot.adminUsers.includes(id)
}

type UsageView = RuntimeSubscriptionQuotasPayload & { readonly isCurrent?: () => boolean }

function expired(view: UsageView | 'error'): boolean {
  if (view === 'error' || !view.isCurrent) return false
  try {
    return !view.isCurrent()
  } catch {
    // An unreadable source cannot authorize delivery of an earlier account's data.
    return true
  }
}

// A missing PATCH receipt cannot tell us whether the old or the new reading is visible.
function failedPatchCleanup(view: UsageView, canRead: () => boolean): 'cancelled' | 'invalidated' | undefined {
  try {
    if (!canRead()) return 'cancelled'
    if (view.isCurrent?.() !== true) return 'invalidated'
  } catch {
    return 'invalidated'
  }
}

// A long poll must resume within five seconds, even if a card request is still in flight.
// Every revision is a full view, so one pending snapshot is enough for a slow writer.
async function* usageViews(
  catalog: RuntimeCatalog,
  canRead: () => boolean,
  refresh: boolean,
  signal: AbortSignal,
): AsyncGenerator<UsageView | 'error'> {
  let pending: UsageView | 'error' | undefined
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  const read = async () => {
    let progress = 'start'
    while (!signal.aborted) {
      if (!canRead()) throw Error('额度查询权限已变更')
      let isCurrent: (() => boolean) | undefined
      const view = await catalog.listSubscriptionQuotas({
        onValidityCheck: check => { isCurrent = check },
        progress, signal, ...(progress === 'start' ? { refresh } : {}),
      })
      if (signal.aborted) return
      pending = { ...view, isCurrent }
      notify()
      if (view.invalidated || !view.nextCursor) return
      if (view.nextCursor === progress || view.nextCursor === 'start') throw Error('额度续读游标无效')
      progress = view.nextCursor
    }
  }
  signal.addEventListener('abort', notify, { once: true })
  void read().catch(() => {
    pending = 'error'
    notify()
  })
  try {
    while (!signal.aborted) {
      if (!pending) await new Promise<void>(resolve => { wake = resolve })
      if (signal.aborted || !pending) return
      const view: UsageView | 'error' = pending
      pending = undefined
      yield view
      if (view === 'error' || view.invalidated || !view.nextCursor) return
    }
  } finally {
    signal.removeEventListener('abort', notify)
  }
}

async function withDeadline<T>(
  send: (request: LarkContactRequest) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  const timeout = new AbortController()
  const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal
  const deadlineMs = Date.now() + DELIVERY_TIMEOUT_MS
  const timer = setTimeout(() => timeout.abort(), DELIVERY_TIMEOUT_MS)
  timer.unref?.()
  let abort: (() => void) | undefined
  try {
    signal.throwIfAborted()
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      send({ signal, deadlineMs }).then(resolve, reject)
    })
  } finally {
    clearTimeout(timer)
    if (abort) signal.removeEventListener('abort', abort)
  }
}

function deliverCard(
  transport: NonNullable<SlashCommandInput['usageTransport']>,
  recipient: string,
  messageId: string | undefined,
  card: Record<string, unknown>,
  parent?: AbortSignal,
): Promise<string> {
  return withDeadline(async request => {
    if (messageId) {
      await transport.patchMessageCard(messageId, card, {
        privateCard: true, throwOnError: true, signal: request.signal, httpDeadlineMs: request.deadlineMs,
      })
      return messageId
    }
    const receipt = await transport.sendProactiveMessage({
      receiveIdType: 'open_id', receiveId: recipient, msgType: 'interactive',
      content: JSON.stringify(card), privateCard: request,
    })
    const id = receipt?.messageId
    if (!id || id.trim() !== id) throw Error('未收到私聊卡片回执')
    return id
  }, parent)
}

export async function handleUsageCommand(host: SlashCommandHost, input: SlashCommandInput): Promise<void> {
  const { command, senderOpenId, usageTransport } = input
  const canRead = () => authorized(host.store.getBot(input.bot.id), input)
  const notify = async (text: string) => {
    try {
      await withDeadline(request => input.reply(text, request), host.shutdownSignal)
    } catch {
      host.ctx.logger.warn('[workmate] 订阅额度命令提示发送失败')
    }
  }
  if (host.shutdownSignal?.aborted) return
  if (!senderOpenId || !authorized(input.bot, input) || !canRead()) {
    return notify('仅限本伙伴的人类管理员查看订阅额度。')
  }
  if (command.args !== '' && command.args !== 'refresh') {
    return notify('用法：/usage 或 /usage refresh')
  }
  if (!usageTransport) return notify(PRIVATE_FAILURE)

  const stop = new AbortController()
  const signal = host.shutdownSignal ? AbortSignal.any([host.shutdownSignal, stop.signal]) : stop.signal
  const timer = setTimeout(() => stop.abort(), QUERY_TIMEOUT_MS)
  timer.unref?.()
  let messageId: string | undefined
  let groupNotice: Promise<void> | undefined
  let lastContent: string | undefined
  const write = async (card: Record<string, unknown>, parent?: AbortSignal) => {
    const content = JSON.stringify(card)
    if (content === lastContent) return
    const first = !messageId
    messageId = await deliverCard(usageTransport, senderOpenId, messageId, card, parent)
    lastContent = content
    if (first && input.chatType === 'group') {
      groupNotice = notify('订阅额度仅在管理员本人私聊中显示，请查看私聊卡片。')
    }
  }
  try {
    for await (const view of usageViews(host.runtimes, canRead, command.args === 'refresh', signal)) {
      if (signal.aborted || !canRead()) break
      // The producer may already have finished while a previous card awaited its receipt.
      if (!expired(view)) {
        try {
          await write(buildUsageCard(view), signal)
        } catch (error) {
          if (!messageId || view === 'error' || view.invalidated || !view.items.length) throw error
          if (signal.aborted) break
          const reason = failedPatchCleanup(view, canRead)
          stop.abort()
          // Only clear the confirmed card, once, with a budget independent of the failed PATCH.
          if (reason) await deliverCard(usageTransport, senderOpenId, messageId, buildUsageCard(reason))
          throw error
        }
        if (signal.aborted || !canRead()) break
        if (!expired(view)) continue
      }
      await write(buildUsageCard('invalidated'), signal)
      return
    }
    if (host.shutdownSignal?.aborted || !canRead()) {
      if (messageId) await write(buildUsageCard('cancelled'))
    } else if (signal.aborted) {
      await write(buildUsageCard('timeout'))
    }
  } catch {
    stop.abort()
    return notify(PRIVATE_FAILURE)
  } finally {
    clearTimeout(timer)
    stop.abort()
    await groupNotice
  }
}
