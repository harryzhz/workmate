import type { Context } from '@deepseek-ai/cordis'
import {
  buildFeishuThreadAppLink,
  buildLiveTopicBoardCard,
  describeLarkApiError,
  redactSecretsAndPii,
  resolveEffectiveCardBot,
  resolveEffectiveTopicBoardEnabled,
  resolveEffectiveTopicChatTabEnabled,
  type CardActionEvent,
  type CardActionResult,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkChatTab,
  type LarkGroupConfig,
  type LiveTopicBoardCardItem,
} from '@workmate/channel-lark'
import { isLoopbackOrigin } from '../session-handoff.js'
import {
  parseViewerTicketV2ExpiryMs,
  verifyScopedViewerTicketV2,
} from '../session-viewer.js'
import type { ChatTopicBoardRecord, TopicBoardPinnedMode } from '../storage/topic-board-repo.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'
import type { LarkBridgeStore } from '../store.js'
import { BOARD_TICKET_DOMAIN } from './topic-board-viewer.js'
import type { TopicChangeEvent, TopicService } from './topic-service.js'

export const DEFAULT_BOARD_DEBOUNCE_MS = 2_000
/** Roll a fresh board card after 13 days (1 day safety margin before Feishu's 14-day patch limit). */
export const DEFAULT_BOARD_ROLL_AGE_MS = 13 * 24 * 60 * 60_000
/** Automatically renew Feishu Chat Tab board URLs when remaining v2 ticket TTL drops below 7 days. */
export const CHAT_TAB_TICKET_REFRESH_LEAD_MS = 7 * 24 * 60 * 60_000
export const DEFAULT_CHAT_TAB_NAME = '任务看板'

const MAX_BOARD_OPEN_ITEMS = 10
const MAX_BOARD_DONE_ITEMS = 5
export const MEMBER_AUTH_CACHE_TTL_MS = 60_000
const MAX_MEMBER_AUTH_CACHE = 256

interface BoardSyncOptions {
  readonly forceNewCard?: boolean
  /** Explicit /tasks pin and /board requests also repair a manually removed Pin. */
  readonly ensurePin?: boolean
}

export interface TopicBoardSyncResult {
  readonly ok: boolean
  readonly action?: 'patched' | 'created' | 'rolled' | 'unpinned'
  readonly messageId?: string
  readonly pinnedMode?: TopicBoardPinnedMode
  readonly warning?: string
  readonly error?: string
  readonly board?: ChatTopicBoardRecord
}

export interface TopicChatTabSyncResult {
  readonly ok: boolean
  readonly action?: 'created' | 'updated' | 'unchanged' | 'removed'
  readonly tabId?: string
  readonly url?: string
  readonly code?: 'loopback_origin' | 'transport_offline' | 'lark_api_error' | 'not_configured'
  readonly error?: string
  readonly board?: ChatTopicBoardRecord
}

export interface TopicBoardServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly topics: TopicService
  getTransport(botId: string): LarkBotTransport | undefined
  getAdvertisedWebOrigin(): string
  sessionWebUrl(sessionId: string): string
  buildPublicBoardUrl(origin: string, chatId: string): string | undefined
  verifyBoardTicket?(chatId: string, ticket: string, nowMs?: number): boolean
  listChatMembers?(botId: string, chatId: string): Promise<readonly { readonly openId: string }[]>
  unbindTopicSession?(topic: ChatTopicRecord): Promise<void>
  isDisposed?(): boolean
  readonly debounceMs?: number
  readonly rollCardAgeMs?: number
  readonly now?: () => number
}

interface ParsedBoardAction {
  readonly op: 'mark_done' | 'reopen' | 'refresh'
  readonly chatId: string
  readonly topicAnchor?: string
}

function formatLarkBoardError(err: unknown): string {
  const detail = describeLarkApiError(err)
  if (detail.hint) return detail.hint
  return `${detail.code ? `飞书错误 ${detail.code}：` : ''}${detail.message}`
}

function formatBoardCardError(err: unknown): string {
  // Missing-scope errors include an app-specific authorization URL.
  if (describeLarkApiError(err).code === '99991672') return '飞书应用缺少对应权限（99991672）'
  return redactSecretsAndPii(formatLarkBoardError(err))
}

function parseTopicBoardActionValue(value: Record<string, unknown>): ParsedBoardAction | undefined {
  if (value.kind !== 'topic_board') return undefined
  const rawOp = typeof value.op === 'string' ? value.op.trim() : ''
  if (rawOp !== 'mark_done' && rawOp !== 'reopen' && rawOp !== 'refresh') return undefined
  const chatId = typeof value.chatId === 'string' ? value.chatId.trim() : ''
  const topicAnchor =
    typeof value.topicAnchor === 'string' && value.topicAnchor.trim()
      ? value.topicAnchor.trim()
      : undefined
  return {
    op: rawOp,
    chatId,
    ...(topicAnchor ? { topicAnchor } : {}),
  }
}

function tabMatchesChatBoard(tab: LarkChatTab, chatId: string): boolean {
  if (tab.tabType !== 'url' || !tab.url) return false
  try {
    const parsed = new URL(tab.url)
    return parsed.pathname.endsWith('/workmate/chat-board') && parsed.searchParams.get('chat') === chatId
  } catch {
    return (
      tab.url.includes('/workmate/chat-board') &&
      (tab.url.includes(`chat=${encodeURIComponent(chatId)}`) || tab.url.includes(`chat=${chatId}`))
    )
  }
}

/**
 * Orchestrates each group's single living Feishu task board card (2s debounced
 * in-place `patch`, 13-day automatic card rolling, independent message Pin and
 * group notice, unique owner enforcement, Fail-Closed card callbacks)
 * and optional Feishu Chat Tab binding.
 */
export class TopicBoardService {
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly chatQueues = new Map<string, Promise<void>>()
  private readonly memberAuthCache = new Map<
    string,
    { readonly memberIds: ReadonlySet<string>; readonly expiresAtMs: number }
  >()
  private readonly unsubscribeTopicChanges: () => void
  private disposed = false

  constructor(private readonly host: TopicBoardServiceHost) {
    this.unsubscribeTopicChanges = this.host.topics.onTopicChanged((event) => {
      this.handleTopicChanged(event)
    })
  }

  private get debounceMs(): number {
    return this.host.debounceMs ?? DEFAULT_BOARD_DEBOUNCE_MS
  }

  private get rollCardAgeMs(): number {
    return this.host.rollCardAgeMs ?? DEFAULT_BOARD_ROLL_AGE_MS
  }

  private nowMs(): number {
    return this.host.now ? this.host.now() : Date.now()
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeTopicChanges()
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    this.chatQueues.clear()
    this.memberAuthCache.clear()
  }

  private isInactive(): boolean {
    return this.disposed || Boolean(this.host.isDisposed?.())
  }

  private loadEffectiveGroup(botId: string, chatId: string): LarkGroupConfig | undefined {
    return typeof this.host.store.getEffectiveGroup === 'function'
      ? this.host.store.getEffectiveGroup(botId, chatId)
      : this.host.store.getGroup(botId, chatId)
  }

  private resolveBoardOwnerBotId(
    chatId: string,
    fallbackBotId: string,
    preferredOwnerBotId?: string,
  ): string {
    const live =
      typeof this.host.topics.resolveLiveOwnerBotId === 'function'
        ? this.host.topics.resolveLiveOwnerBotId(chatId, preferredOwnerBotId, fallbackBotId)
        : undefined
    if (live) return live
    return this.host.topics.resolveOwnerBotId(chatId, fallbackBotId)
  }

  private handleTopicChanged(event: TopicChangeEvent): void {
    if (this.isInactive()) return
    const ownerBotId = this.resolveBoardOwnerBotId(
      event.chatId,
      event.topic.ownerBotId,
      event.topic.ownerBotId,
    )
    const ownerBot = this.host.store.getBot(ownerBotId)
    if (!ownerBot || !ownerBot.enabled) return
    const ownerGroup = this.loadEffectiveGroup(ownerBot.id, event.chatId)
    if (!resolveEffectiveTopicBoardEnabled(ownerBot, ownerGroup)) return
    this.scheduleRefresh(event.chatId, ownerBot.id)
  }

  /**
   * Schedules a debounced (2s) single-chat board refresh. Repeated topic mutations
   * within the debounce window coalesce into one `patchMessageCard` call.
   */
  scheduleRefresh(rawChatId: string, fallbackBotId: string): void {
    if (this.isInactive()) return
    const chatId = rawChatId.trim()
    if (!chatId) return
    const existing = this.debounceTimers.get(chatId)
    if (existing) clearTimeout(existing)

    const timer = setTimeout(() => {
      this.debounceTimers.delete(chatId)
      if (this.isInactive()) return
      void this.syncBoardNow(chatId, fallbackBotId).catch((err) => {
        this.host.ctx.logger?.warn?.(
          `[workmate][topic-board] debounced refresh failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(chatId, timer)
  }

  private cancelPendingDebounce(chatId: string): void {
    const timer = this.debounceTimers.get(chatId)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(chatId)
    }
  }

  private enqueueChatTask<T>(chatId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chatQueues.get(chatId) ?? Promise.resolve()
    const run = prev
      .catch(() => {
        // Prior chat board task already handled/logged its own error.
      })
      .then(task)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    const tracked = tail.finally(() => {
      if (this.chatQueues.get(chatId) === tracked) {
        this.chatQueues.delete(chatId)
      }
    })
    this.chatQueues.set(chatId, tracked)
    return run
  }

  buildBoardCard(
    chatId: string,
    ownerBot: LarkBotConfig,
    ownerGroup?: LarkGroupConfig,
  ): Record<string, unknown> {
    const counts = this.host.store.topicRepo.countTopicsByChat(chatId)
    const activeItems = this.host.store.topicRepo.listTopicsByChat(chatId, {
      status: 'active',
      limit: MAX_BOARD_OPEN_ITEMS,
    })
    const waitingItems = this.host.store.topicRepo.listTopicsByChat(chatId, {
      status: 'waiting',
      limit: MAX_BOARD_OPEN_ITEMS,
    })
    const openTopics = [...activeItems, ...waitingItems]
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, MAX_BOARD_OPEN_ITEMS)
    const doneTopics = this.host.store.topicRepo.listTopicsByChat(chatId, {
      status: 'done',
      limit: MAX_BOARD_DONE_ITEMS,
    })

    const cardBot = resolveEffectiveCardBot(ownerBot, ownerGroup)
    const toCardItem = (topic: ChatTopicRecord): LiveTopicBoardCardItem => {
      const topicOwner = this.host.store.getBot(topic.ownerBotId)
      const threadUrl = buildFeishuThreadAppLink(chatId, topic.threadId)
      const sessionUrl =
        cardBot.dshSessionLinkInCard && topic.latestSessionId
          ? this.host.sessionWebUrl(topic.latestSessionId)
          : undefined
      return {
        topicAnchor: topic.topicAnchor,
        title: topic.title || '未命名话题',
        status: topic.status,
        ...(topicOwner?.name ? { ownerName: topicOwner.name } : {}),
        ...(topic.creatorName ? { creatorName: topic.creatorName } : {}),
        ...(topic.lastActorName ? { lastActorName: topic.lastActorName } : {}),
        updatedAtMs: topic.updatedAtMs,
        turnCount: topic.turnCount,
        ...(threadUrl ? { threadUrl } : {}),
        ...(sessionUrl ? { sessionUrl } : {}),
      }
    }

    const origin = this.host.getAdvertisedWebOrigin().trim()
    const boardUrl =
      origin && !isLoopbackOrigin(origin)
        ? this.host.buildPublicBoardUrl(origin, chatId)
        : undefined

    return buildLiveTopicBoardCard({
      chatId,
      ...(ownerGroup?.chatName ? { chatName: ownerGroup.chatName } : {}),
      counts,
      openItems: openTopics.map(toCardItem),
      doneItems: doneTopics.map(toCardItem),
      ...(boardUrl ? { boardUrl } : {}),
      nowMs: this.nowMs(),
    })
  }

  /**
   * Immediately creates, patches, or rolls (after 13 days / invalidation) the group's
   * single living task board card, serialized per `chatId`.
   */
  syncBoardNow(
    rawChatId: string,
    fallbackBotId: string,
    options: BoardSyncOptions = {},
  ): Promise<TopicBoardSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    this.cancelPendingDebounce(chatId)
    return this.enqueueChatTask(chatId, () =>
      this.performSyncBoard(chatId, fallbackBotId, options),
    )
  }

  private async performSyncBoard(
    chatId: string,
    fallbackBotId: string,
    options: BoardSyncOptions,
  ): Promise<TopicBoardSyncResult> {
    if (this.isInactive()) return { ok: false, error: '服务已停止' }

    const ownerBotId = this.resolveBoardOwnerBotId(chatId, fallbackBotId)
    const ownerBot = this.host.store.getBot(ownerBotId)
    if (!ownerBot) return { ok: false, error: `未找到主控数字伙伴 ${ownerBotId}` }

    const repo = this.host.store.topicBoardRepo
    const existing = repo.getBoard(chatId)
    const transport = this.host.getTransport(ownerBot.id)
    if (!transport) {
      const err = `主控数字伙伴「${ownerBot.name}」当前未连接飞书，暂无法更新群顶看板`
      repo.recordError(chatId, existing?.botId ?? ownerBot.id, err, this.nowMs())
      return { ok: false, error: err }
    }

    const ownerGroup = this.loadEffectiveGroup(ownerBot.id, chatId)
    const card = this.buildBoardCard(chatId, ownerBot, ownerGroup)
    const nowMs = this.nowMs()
    const canPatch =
      !options.forceNewCard &&
      existing?.botId === ownerBot.id &&
      (existing.boardCreatedAtMs === undefined || nowMs - existing.boardCreatedAtMs < this.rollCardAgeMs)

    let patched = false
    if (canPatch && existing.boardMessageId) {
      try {
        await transport.patchMessageCard(existing.boardMessageId, card, { throwOnError: true })
        patched = true
      } catch (err) {
        // Only a recalled, expired or deleted message warrants posting a replacement.
        const { code } = describeLarkApiError(err)
        if (code !== '230011' && code !== '230031' && code !== '230110') {
          const error = `更新原卡片失败（${formatBoardCardError(err)}），已保留原卡，请稍后重试`
          repo.recordError(chatId, ownerBot.id, error, nowMs)
          return { ok: false, error }
        }
      }
    }

    let result: TopicBoardSyncResult
    if (patched && existing?.boardMessageId) {
      const board = repo.upsertBoard({
        chatId,
        botId: ownerBot.id,
        lastSyncedAtMs: nowMs,
        updatedAtMs: nowMs,
      })
      result = {
        ok: true,
        action: 'patched',
        messageId: existing.boardMessageId,
        pinnedMode: existing.pinnedMode,
        board,
      }
    } else {
      result = await this.sendFreshBoardCard({ chatId, ownerBot, transport, card, existing, nowMs })
    }
    if (!result.ok || !result.messageId) return result
    if (!patched || options.ensurePin) {
      result = await this.ensureBoardPin(chatId, ownerBot.id, transport, result.messageId, result)
    }
    if (result.ok) {
      await this.maybeRefreshExpiringChatTab(chatId, ownerBot, ownerGroup, result.board, nowMs)
    }
    return result
  }

  private verifyExistingBoardTicket(chatId: string, ticket: string, nowMs: number): boolean {
    if (typeof this.host.verifyBoardTicket === 'function') {
      return this.host.verifyBoardTicket(chatId, ticket, nowMs)
    }
    if (typeof this.host.store.getViewerTicketSecret === 'function') {
      return verifyScopedViewerTicketV2(
        this.host.store.getViewerTicketSecret(),
        BOARD_TICKET_DOMAIN,
        chatId,
        ticket,
        nowMs,
      )
    }
    const expMs = parseViewerTicketV2ExpiryMs(ticket)
    return expMs !== undefined && nowMs <= expMs
  }

  private isBoardTabUrlFresh(
    existingUrl: string | undefined,
    targetUrl: string,
    chatId: string,
    nowMs: number,
  ): boolean {
    if (!existingUrl) return false
    let existingParsed: URL
    let targetParsed: URL
    try {
      existingParsed = new URL(existingUrl)
      targetParsed = new URL(targetUrl)
    } catch {
      return false
    }
    if (
      existingParsed.origin !== targetParsed.origin ||
      existingParsed.pathname !== targetParsed.pathname ||
      existingParsed.searchParams.get('chat') !== chatId
    ) {
      return false
    }
    const ticket = existingParsed.searchParams.get('ticket')?.trim() ?? ''
    if (!ticket) return false
    const expMs = parseViewerTicketV2ExpiryMs(ticket)
    if (expMs === undefined) return false
    if (expMs - nowMs < CHAT_TAB_TICKET_REFRESH_LEAD_MS) return false
    return this.verifyExistingBoardTicket(chatId, ticket, nowMs)
  }

  private async maybeRefreshExpiringChatTab(
    chatId: string,
    ownerBot: LarkBotConfig,
    ownerGroup: LarkGroupConfig | undefined,
    board: ChatTopicBoardRecord | undefined,
    nowMs: number,
  ): Promise<void> {
    if (!board?.chatTabId && !board?.chatTabUrl) return
    if (!resolveEffectiveTopicChatTabEnabled(ownerBot, ownerGroup)) return
    const origin = this.host.getAdvertisedWebOrigin().trim()
    if (!origin || isLoopbackOrigin(origin)) return
    const freshTarget = this.host.buildPublicBoardUrl(origin, chatId)
    if (!freshTarget) return
    if (this.isBoardTabUrlFresh(board.chatTabUrl, freshTarget, chatId, nowMs)) return
    try {
      // Runs inside the per-chat serialized queue of `performSyncBoard` (never re-enqueues).
      await this.performSyncChatTab(chatId, ownerBot.id)
    } catch (err) {
      // Non-critical background tab renewal: never fail the primary board card sync.
      this.host.ctx.logger?.warn?.(
        `[workmate][topic-board] auto-renew chat tab failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private async sendFreshBoardCard(input: {
    readonly chatId: string
    readonly ownerBot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly card: Record<string, unknown>
    readonly existing: ChatTopicBoardRecord | undefined
    readonly nowMs: number
  }): Promise<TopicBoardSyncResult> {
    const { chatId, ownerBot, transport, card, existing, nowMs } = input
    let newMsgId: string | undefined
    try {
      const sent = await transport.sendProactiveMessage({
        receiveIdType: 'chat_id',
        receiveId: chatId,
        msgType: 'interactive',
        content: JSON.stringify(card),
      })
      newMsgId = sent.messageId?.trim()
    } catch (err) {
      const readable = `发送群任务看板卡片失败：${formatBoardCardError(err)}`
      this.host.store.topicBoardRepo.recordError(chatId, existing?.botId ?? ownerBot.id, readable, nowMs)
      return { ok: false, error: readable }
    }
    if (!newMsgId) {
      const readable = '发送群任务看板卡片未返回 message_id'
      this.host.store.topicBoardRepo.recordError(chatId, existing?.botId ?? ownerBot.id, readable, nowMs)
      return { ok: false, error: readable }
    }

    let pinnedMode: TopicBoardPinnedMode = 'none'
    let warning: string | undefined
    try {
      await transport.putChatTopNotice(chatId, newMsgId)
      pinnedMode = 'top_notice'
    } catch (topErr) {
      warning = `群置顶不可用（${formatBoardCardError(topErr)}）`
    }

    const repo = this.host.store.topicBoardRepo
    if (existing?.boardMessageId && existing.pinnedMode === 'pin') {
      repo.trackPin(chatId, existing.boardMessageId, existing.botId)
    }
    const board = repo.updateBoardMessage(chatId, {
      botId: ownerBot.id,
      boardMessageId: newMsgId,
      boardCreatedAtMs: nowMs,
      pinnedMode,
      lastSyncedAtMs: nowMs,
      lastError: warning ?? null,
      updatedAtMs: nowMs,
    })

    return {
      ok: true,
      action: existing?.boardMessageId ? 'rolled' : 'created',
      messageId: newMsgId,
      pinnedMode,
      ...(warning ? { warning } : {}),
      ...(board ? { board } : {}),
    }
  }

  private async ensureBoardPin(
    chatId: string,
    botId: string,
    transport: LarkBotTransport,
    messageId: string,
    result: TopicBoardSyncResult,
  ): Promise<TopicBoardSyncResult> {
    const repo = this.host.store.topicBoardRepo
    // A timeout can occur after Feishu accepted the Pin. Retain the target for
    // idempotent deletion even when the acknowledgement is lost.
    const newlyTracked = repo.trackPin(chatId, messageId, botId)
    try {
      await transport.pinMessage(messageId)
    } catch (err) {
      // A definite rejection cannot have created a new Pin. Keep any earlier target.
      const { code } = describeLarkApiError(err)
      if (newlyTracked && code && ['230027', '230046', '230047', '99991672'].includes(code)) {
        repo.forgetPin(chatId, messageId)
      }
      const error = `消息 Pin 失败（${formatBoardCardError(err)}）。请用 /tasks pin 重试`
      const board = repo.recordError(chatId, botId, error, this.nowMs())
      return { ...result, ok: false, error, board }
    }

    const cleanup = await this.removeBoardPins(chatId, transport, messageId)
    const warning = [result.warning, cleanup && `${cleanup}，请用 /tasks pin 重试`]
      .filter(Boolean)
      .join('。')
    // Keep the legacy surface indicator for notice cleanup and existing clients.
    const pinnedMode = result.pinnedMode === 'top_notice' ? 'top_notice' : 'pin'
    const board = repo.upsertBoard({
      chatId,
      botId,
      pinnedMode,
      lastError: warning || null,
      updatedAtMs: this.nowMs(),
    })
    return { ...result, pinnedMode, board, ...(warning ? { warning } : {}) }
  }

  private async removeBoardPins(
    chatId: string,
    fallback: LarkBotTransport | undefined,
    keepMessageId?: string,
  ): Promise<string | undefined> {
    const repo = this.host.store.topicBoardRepo
    const label = keepMessageId ? '旧卡' : '看板'
    let warning: string | undefined
    const targets = repo.listPins(chatId, keepMessageId)
    for (const { messageId, botId } of targets) {
      const transport = this.host.getTransport(botId) ?? fallback
      if (!transport) {
        warning ??= `无法取消${label} Pin，机器人未连接飞书`
        continue
      }
      try {
        await transport.unpinMessage(messageId)
      } catch (err) {
        warning ??= `取消${label} Pin 失败（${formatBoardCardError(err)}）`
        continue
      }
      repo.forgetPin(chatId, messageId)
    }
    if (!warning && targets.length && repo.listPins(chatId, keepMessageId).length) {
      return `仍有${label} Pin 待取消`
    }
    return warning
  }

  unpinBoard(rawChatId: string, fallbackBotId = ''): Promise<TopicBoardSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    this.cancelPendingDebounce(chatId)
    return this.enqueueChatTask(chatId, async () => {
      const repo = this.host.store.topicBoardRepo
      const ownerBotId = this.resolveBoardOwnerBotId(chatId, fallbackBotId)
      const existing = repo.getBoard(chatId)
      const targetBotId = existing?.botId || ownerBotId
      const transport = this.host.getTransport(targetBotId) ?? this.host.getTransport(ownerBotId)
      const warnings: string[] = []
      if (existing?.boardMessageId && existing.pinnedMode === 'pin') {
        repo.trackPin(chatId, existing.boardMessageId, targetBotId)
      }
      const pinWarning = await this.removeBoardPins(chatId, transport)
      if (pinWarning) warnings.push(pinWarning)

      // Feishu deletes the notice by chat, never do this for a Pin-only card or on rotation.
      let hasNotice = Boolean(existing?.boardMessageId && existing.pinnedMode === 'top_notice')
      if (hasNotice && transport) {
        try {
          await transport.deleteChatTopNotice(chatId)
          hasNotice = false
        } catch (err) {
          warnings.push(`取消群置顶失败（${formatBoardCardError(err)}）`)
        }
      } else if (hasNotice) {
        warnings.push('无法取消群置顶，机器人未连接飞书')
      }

      const warning = warnings.join('。')
      const pinnedMode = hasNotice ? 'top_notice' : 'none'
      const board = warning
        ? repo.upsertBoard({
            chatId,
            botId: targetBotId,
            pinnedMode,
            lastError: warning,
            updatedAtMs: this.nowMs(),
          })
        : repo.clearBoardMessage(chatId, {
            botId: ownerBotId,
            lastError: null,
            updatedAtMs: this.nowMs(),
          })
      return { ok: true, action: 'unpinned', pinnedMode, board, ...(warning ? { warning } : {}) }
    })
  }

  /**
   * Idempotently creates or updates the group's Feishu Chat Tab pointing to
   * `/workmate/chat-board?chat=<chatId>&ticket=<hmac>`. Refuses loopback origins.
   */
  syncChatTab(rawChatId: string, fallbackBotId: string): Promise<TopicChatTabSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    return this.enqueueChatTask(chatId, () => this.performSyncChatTab(chatId, fallbackBotId))
  }

  private async performSyncChatTab(
    chatId: string,
    fallbackBotId: string,
  ): Promise<TopicChatTabSyncResult> {
    const ownerBotId = this.resolveBoardOwnerBotId(chatId, fallbackBotId)
    const nowMs = this.nowMs()
    const origin = this.host.getAdvertisedWebOrigin().trim()
    if (!origin || isLoopbackOrigin(origin)) {
      const error =
        '当前服务访问地址为本机回环地址，无法挂载到飞书群顶栏标签页。请先配置公网或局域网可访问的 publicBaseUrl。'
      this.host.store.topicBoardRepo.recordError(chatId, ownerBotId, error, nowMs)
      return { ok: false, code: 'loopback_origin', error }
    }

    const url = this.host.buildPublicBoardUrl(origin, chatId)
    if (!url) {
      const error = '无法生成只读任务看板链接，请检查服务访问地址配置。'
      this.host.store.topicBoardRepo.recordError(chatId, ownerBotId, error, nowMs)
      return { ok: false, code: 'not_configured', error }
    }

    const transport = this.host.getTransport(ownerBotId)
    if (!transport) {
      const error = `主控数字伙伴 ${ownerBotId} 当前未连接飞书，暂无法同步群顶栏标签页`
      this.host.store.topicBoardRepo.recordError(chatId, ownerBotId, error, nowMs)
      return { ok: false, code: 'transport_offline', error }
    }

    try {
      const existingBoard = this.host.store.topicBoardRepo.getBoard(chatId)
      const tabs = await transport.listChatTabs(chatId)
      const matched =
        (existingBoard?.chatTabId
          ? tabs.find((t) => t.tabId === existingBoard.chatTabId)
          : undefined) ?? tabs.find((t) => tabMatchesChatBoard(t, chatId))

      if (
        matched &&
        matched.tabName === DEFAULT_CHAT_TAB_NAME &&
        this.isBoardTabUrlFresh(matched.url, url, chatId, nowMs)
      ) {
        const preservedUrl = matched.url || url
        const board = this.host.store.topicBoardRepo.updateBoardTab(chatId, {
          botId: ownerBotId,
          chatTabId: matched.tabId,
          chatTabUrl: preservedUrl,
          lastSyncedAtMs: nowMs,
          lastError: null,
          updatedAtMs: nowMs,
        })
        return {
          ok: true,
          action: 'unchanged',
          tabId: matched.tabId,
          url: preservedUrl,
          ...(board ? { board } : {}),
        }
      }

      if (matched) {
        const updatedTab = await transport.updateChatTab(chatId, {
          tabId: matched.tabId,
          tabName: DEFAULT_CHAT_TAB_NAME,
          url,
        })
        const finalTabId = updatedTab?.tabId ?? matched.tabId
        const board = this.host.store.topicBoardRepo.updateBoardTab(chatId, {
          botId: ownerBotId,
          chatTabId: finalTabId,
          chatTabUrl: url,
          lastSyncedAtMs: nowMs,
          lastError: null,
          updatedAtMs: nowMs,
        })
        return { ok: true, action: 'updated', tabId: finalTabId, url, ...(board ? { board } : {}) }
      }

      const created = await transport.createChatTab(chatId, {
        tabName: DEFAULT_CHAT_TAB_NAME,
        url,
      })
      const createdTabId = created?.tabId ?? ''
      const board = createdTabId
        ? this.host.store.topicBoardRepo.updateBoardTab(chatId, {
            botId: ownerBotId,
            chatTabId: createdTabId,
            chatTabUrl: url,
            lastSyncedAtMs: nowMs,
            lastError: null,
            updatedAtMs: nowMs,
          })
        : this.host.store.topicBoardRepo.upsertBoard({
            chatId,
            botId: ownerBotId,
            chatTabUrl: url,
            lastSyncedAtMs: nowMs,
            lastError: null,
            updatedAtMs: nowMs,
          })
      return {
        ok: true,
        action: 'created',
        ...(createdTabId ? { tabId: createdTabId } : {}),
        url,
        ...(board ? { board } : {}),
      }
    } catch (err) {
      const error = `同步飞书群顶栏标签页失败（请确认应用已开通 im:chat.tabs:read 与 im:chat.tabs:write_only 权限）：${formatLarkBoardError(err)}`
      this.host.store.topicBoardRepo.recordError(chatId, ownerBotId, error, nowMs)
      return { ok: false, code: 'lark_api_error', error }
    }
  }

  removeChatTab(rawChatId: string, fallbackBotId = ''): Promise<TopicChatTabSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    return this.enqueueChatTask(chatId, async () => {
      const ownerBotId = this.resolveBoardOwnerBotId(chatId, fallbackBotId)
      const existing = this.host.store.topicBoardRepo.getBoard(chatId)
      const transport =
        (existing?.botId ? this.host.getTransport(existing.botId) : undefined) ??
        this.host.getTransport(ownerBotId)
      const nowMs = this.nowMs()

      if (transport) {
        try {
          let tabId = existing?.chatTabId
          if (!tabId) {
            const tabs = await transport.listChatTabs(chatId)
            tabId = tabs.find((t) => tabMatchesChatBoard(t, chatId))?.tabId
          }
          if (tabId) {
            await transport.deleteChatTabs(chatId, [tabId])
          }
        } catch (err) {
          const error = `移除飞书群顶栏标签页失败：${formatLarkBoardError(err)}`
          this.host.store.topicBoardRepo.recordError(chatId, ownerBotId, error, nowMs)
          return { ok: false, code: 'lark_api_error', error }
        }
      }

      const board = this.host.store.topicBoardRepo.clearBoardTab(chatId, {
        botId: ownerBotId,
        lastError: null,
        updatedAtMs: nowMs,
      })
      return { ok: true, action: 'removed', ...(board ? { board } : {}) }
    })
  }

  /**
   * Handles Feishu `card.action.trigger` callbacks for `kind === 'topic_board'`.
   * Enforces Fail-Closed chatId consistency and operator membership/admin/creator authorization.
   */
  async handleCardAction(action: CardActionEvent): Promise<CardActionResult | undefined> {
    const parsed = parseTopicBoardActionValue(action.actionValue)
    if (!parsed) return undefined

    const operatorOpenId = action.operatorOpenId?.trim() ?? ''
    if (!parsed.chatId || !operatorOpenId) {
      return { toast: '无法验证操作人身份，操作已拒绝。', toastType: 'error' }
    }
    if (action.chatId && action.chatId.trim() && action.chatId.trim() !== parsed.chatId) {
      return { toast: '拒绝跨群操作任务看板。', toastType: 'error' }
    }

    const ownerBotId = this.resolveBoardOwnerBotId(parsed.chatId, action.botId)
    const ownerBot = this.host.store.getBot(ownerBotId) ?? this.host.store.getBot(action.botId)
    if (!ownerBot) {
      return { toast: '未找到负责该群的数字伙伴。', toastType: 'error' }
    }

    const targetTopic = parsed.topicAnchor
      ? this.host.store.topicRepo.getTopic(parsed.chatId, parsed.topicAnchor)
      : undefined

    const authorized = await this.isOperatorAuthorizedForChat({
      chatId: parsed.chatId,
      ownerBot,
      actionBotId: action.botId,
      operatorOpenId,
      ...(targetTopic ? { targetTopic } : {}),
    })
    if (!authorized) {
      return { toast: '无权操作本群任务看板（仅限本群成员或管理员）。', toastType: 'error' }
    }

    return await this.executeBoardCardAction(parsed, ownerBot, targetTopic)
  }

  private async isOperatorAuthorizedForChat(input: {
    readonly chatId: string
    readonly ownerBot: LarkBotConfig
    readonly actionBotId: string
    readonly operatorOpenId: string
    readonly targetTopic?: ChatTopicRecord
  }): Promise<boolean> {
    const { chatId, ownerBot, actionBotId, operatorOpenId, targetTopic } = input
    if (ownerBot.adminUsers.includes(operatorOpenId)) return true
    if (actionBotId !== ownerBot.id) {
      const actionBot = this.host.store.getBot(actionBotId)
      if (actionBot?.adminUsers.includes(operatorOpenId)) return true
    }
    if (targetTopic?.creatorOpenId && targetTopic.creatorOpenId === operatorOpenId) {
      return true
    }

    // Feishu `open_id` is app-scoped: always query & cache membership under the callback's
    // `actionBotId` first so `action.operatorOpenId` matches the exact app namespace.
    const cleanActionBotId = actionBotId.trim()
    const actionBotAvailable = this.host.listChatMembers
      ? Boolean(
          cleanActionBotId &&
            (this.host.getTransport(cleanActionBotId) || this.host.store.getBot(cleanActionBotId)),
        )
      : Boolean(cleanActionBotId && this.host.getTransport(cleanActionBotId))
    const lookupBotId = actionBotAvailable ? cleanActionBotId : ownerBot.id
    const cacheKey = `${lookupBotId}:${chatId}`
    const nowMs = this.nowMs()
    const cached = this.memberAuthCache.get(cacheKey)
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.memberIds.has(operatorOpenId)
    }

    try {
      let members: readonly { readonly openId: string }[] | undefined
      if (this.host.listChatMembers) {
        members = await this.host.listChatMembers(lookupBotId, chatId)
      } else {
        const transport = this.host.getTransport(lookupBotId)
        members = transport ? await transport.listChatMembersAndBots(chatId) : undefined
      }
      if (!members) return false
      const memberIds = new Set(members.map((m) => m.openId.trim()).filter(Boolean))
      if (this.memberAuthCache.size >= MAX_MEMBER_AUTH_CACHE) {
        const oldestKey = this.memberAuthCache.keys().next().value
        if (oldestKey) this.memberAuthCache.delete(oldestKey)
      }
      this.memberAuthCache.set(cacheKey, {
        memberIds,
        expiresAtMs: nowMs + MEMBER_AUTH_CACHE_TTL_MS,
      })
      return memberIds.has(operatorOpenId)
    } catch {
      // Fail-closed when membership cannot be verified.
      return false
    }
  }

  private async executeBoardCardAction(
    parsed: ParsedBoardAction,
    ownerBot: LarkBotConfig,
    targetTopic: ChatTopicRecord | undefined,
  ): Promise<CardActionResult> {
    const { chatId, op, topicAnchor } = parsed
    let toastContent = '任务看板已刷新'
    let toastType: 'success' | 'info' | 'warning' = 'info'

    if (op === 'mark_done') {
      if (!topicAnchor || !targetTopic) {
        return { toast: '该话题记录不存在或已清理。', toastType: 'warning' }
      }
      const updated = await this.host.topics.markDone({
        chatId,
        botId: ownerBot.id,
        topicAnchor,
        reason: 'board_done',
      })
      if (updated) {
        await this.host.unbindTopicSession?.(updated).catch(() => {
          // Best-effort archive of any active session bound to the completed topic.
        })
      }
      toastType = 'success'
      toastContent = '已标记为已完成'
    } else if (op === 'reopen') {
      if (!topicAnchor || !targetTopic) {
        return { toast: '该话题记录不存在或已清理。', toastType: 'warning' }
      }
      await this.host.topics.reopenTopic({
        chatId,
        topicAnchor,
        reason: 'board_reopen',
      })
      toastType = 'success'
      toastContent = '已重新开启话题'
    }

    // Cancel any debounce timer scheduled by the mutation above because we return
    // the freshly rendered card directly for Feishu's in-place callback patch.
    this.cancelPendingDebounce(chatId)
    const ownerGroup = this.loadEffectiveGroup(ownerBot.id, chatId)
    const freshCard = this.buildBoardCard(chatId, ownerBot, ownerGroup)
    const nowMs = this.nowMs()
    const existingBoard = this.host.store.topicBoardRepo.getBoard(chatId)
    if (existingBoard) {
      this.host.store.topicBoardRepo.upsertBoard({
        chatId,
        botId: ownerBot.id,
        lastSyncedAtMs: nowMs,
        updatedAtMs: nowMs,
      })
    }
    return {
      card: freshCard,
      toast: toastContent,
      toastType,
    }
  }
}
