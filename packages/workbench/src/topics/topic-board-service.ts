import type { Context } from '@deepseek-ai/cordis'
import {
  buildFeishuThreadAppLink,
  buildLiveTopicBoardCard,
  describeLarkApiError,
  redactSecretsAndPii,
  resolveEffectiveCardBot,
  resolveEffectiveTopicChatTabEnabled,
  type CardActionEvent,
  type CardActionResult,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type LiveTopicBoardCardItem,
} from '@workmate/channel-lark'
import { isLoopbackOrigin } from '../session-handoff.js'
import {
  parseViewerTicketV2ExpiryMs,
  verifyScopedViewerTicketV2,
} from '../session-viewer.js'
import { TAB_MAINTAINER_REQUIRED, type ChatTopicBoardRecord, type TabTarget, type TopicBoardPinnedMode } from '../storage/topic-board-repo.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'
import type { LarkBridgeStore } from '../store.js'
import { inspectChatTopicSurfaceState } from './topic-surface-state.js'
import { BOARD_TICKET_DOMAIN } from './topic-board-viewer.js'
import {
  checkTabActor, checkTabTarget, createBoardTab, findBoardTab, matchesInlineTab, missingTabMessage, PENDING_DELETE,
  readTabTarget, recordTabArrival, remainingUpdates, updateAddress, updateRemoteBoardTab, verifyMissingTab, type TabConfirmation,
} from './topic-tab-reconciliation.js'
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

interface BoardRemoval {
  readonly token: symbol
  readonly chatIds: ReadonlySet<string>
  readonly botId?: string
}

function conflictsWithRemoval(
  removal: BoardRemoval,
  chatId: string,
  botId: string,
  ownerId: string,
): boolean {
  return removal.chatIds.has(chatId) || removal.botId === botId || removal.botId === ownerId
}

interface BoardWriter {
  readonly chatId: string
  readonly botId: string
  readonly transport: LarkBotTransport
}

interface BoardWriteInterruption {
  readonly ok: false
  readonly error: string
}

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

export function formatBoardOperationError(err: unknown): string {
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

/**
 * Orchestrates each group's single living Feishu task board card (2s debounced
 * in-place `patch`, 13-day automatic card rolling, independent message Pin and
 * group notice, unique owner enforcement, Fail-Closed card callbacks)
 * and optional Feishu Chat Tab binding.
 */
export class TopicBoardService {
  private readonly debounceTimers = new Map<string, {
    timer: ReturnType<typeof setTimeout>
    botId: string
    mode: 'both' | 'tab' | 'superseded'
  }>()
  private readonly activeTasks = new Set<{ chatId: string; botId: string; ownerId: string }>()
  private readonly removals = new Set<BoardRemoval>()
  private readonly closingTabs = new Set<string>()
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
    for (const { timer } of this.debounceTimers.values()) {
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

  private resolveTopicOwnerBotId(chatId: string, fallbackBotId: string): string {
    const { topics } = this.host
    return topics.resolveLiveOwnerBotId?.(chatId, undefined, fallbackBotId)
      ?? topics.resolveOwnerBotId(chatId, fallbackBotId)
  }

  // Before the first discovery sync an incoming command can establish a binding.
  // Afterwards a missing chat is authoritative, even with a live REST connection.
  private canOperateInChat(chatId: string, botId: string): boolean {
    const { store } = this.host
    return Boolean(store.getBot(botId)?.enabled) &&
      (!store.hasSyncedChatsForBot(botId) || store.isBotInChat(botId, chatId))
  }

  // Stopped WS clients keep REST access for draining sessions. A board operation
  // must still own the live connection, even after a reconnect to the same app.
  private interruptedWrite({ chatId, botId, transport }: BoardWriter): BoardWriteInterruption | undefined {
    if (this.isInactive() || !this.canOperateInChat(chatId, botId)) {
      return { ok: false, error: '看板维护者已不在群内或已停用，请重试' }
    }
    const state = transport.state
    if (
      this.host.getTransport(botId) !== transport ||
      !state?.larkAppId ||
      (state.botId && state.botId !== botId) ||
      state.larkAppId !== this.host.store.getBot(botId)?.larkAppId
    ) {
      return { ok: false, error: '看板维护者的飞书应用或连接已变更，请稍后重试' }
    }
    return undefined
  }

  private resolveMaintainer(
    chatId: string,
    callerId: string,
    mode: 'refresh' | 'sync' | 'enable',
  ): string | undefined {
    const { store, topics } = this.host
    const { boardBotIds, anyGroupBound } = inspectChatTopicSurfaceState(store, chatId)
    const coordinator = topics.resolveOwnerBotId(chatId, '')
    const current = store.topicBoardRepo.getBoard(chatId)?.botId
    if (boardBotIds.has(coordinator)) return coordinator
    if (current && boardBotIds.has(current)) return current
    if (boardBotIds.has(callerId)) return callerId
    if (boardBotIds.size) return [...boardBotIds].sort()[0]
    if (mode === 'refresh') return undefined

    // An explicit first publication may precede both discovery and configuration.
    // Once bindings exist, never recreate a removed coordinator on a peer's behalf.
    for (const id of [coordinator, callerId]) {
      if (!id || !this.canOperateInChat(chatId, id)) continue
      const group = store.getGroup(id, chatId)
      if (id !== callerId && !group) {
        if (anyGroupBound || (mode === 'enable' && !store.isBotInChat(id, chatId))) continue
      }
      if (group && !this.loadEffectiveGroup(id, chatId)?.enabled) continue
      if (mode === 'sync' && group?.topicBoardEnabled === 'off') continue
      return id
    }
    return undefined
  }

  enableBoardForCommand(chatId: string, callerId: string): boolean {
    const botId = this.resolveMaintainer(chatId, callerId, 'enable')
    if (!botId) return false
    // Keep the receiving bot eligible for takeover when a coordinator publishes.
    const { store } = this.host
    for (const id of new Set([botId, callerId])) {
      if (!this.canOperateInChat(chatId, id)) continue
      const binding = store.getGroup(id, chatId)
      if (binding?.topicBoardEnabled === 'on' || (binding && !this.loadEffectiveGroup(id, chatId)?.enabled)) continue
      store.upsertGroup({ botId: id, chatId, topicBoardEnabled: 'on' })
    }
    return true
  }

  private handleTopicChanged(event: TopicChangeEvent): void {
    this.scheduleRefresh(event.chatId, event.topic.ownerBotId)
  }

  private tabRefreshOwner(chatId: string): string | undefined {
    const repo = this.host.store.topicBoardRepo
    const actor = repo.tabActor(chatId)
    if (actor) return actor.botId
    // A legacy Tab acquires its first known maintainer when its upgrade is dispatched.
    const pending = repo.pendingTabOperation(chatId)
    return pending?.operation === 'update' && pending.receiptId ? pending.actor?.botId : undefined
  }

  /**
   * Schedules a debounced (2s) single-chat board refresh. Repeated topic mutations
   * within the debounce window coalesce into one `patchMessageCard` call.
   */
  scheduleRefresh(rawChatId: string, fallbackBotId: string): void {
    if (this.isInactive()) return
    const chatId = rawChatId.trim()
    if (!chatId) return
    this.cancelPendingDebounce(chatId)
    const publisher = this.resolveMaintainer(chatId, fallbackBotId, 'refresh')
    const botId = publisher ?? this.tabRefreshOwner(chatId)
    if (!botId || this.conflictsWithPendingRemoval(chatId, botId, botId)) return

    const timer = setTimeout(() => {
      const pending = this.debounceTimers.get(chatId)
      this.debounceTimers.delete(chatId)
      if (!pending || this.isInactive()) return
      void this.enqueueChatTask(chatId, botId, async () => {
        if (pending.mode === 'superseded' || this.isInactive()) return
        const owner = pending.mode === 'both' ? this.resolveMaintainer(chatId, botId, 'refresh') : undefined
        if (owner) await this.performSyncBoard(chatId, owner, {})
        else await this.refreshChatTab(chatId)
      }, { route: 'direct' }).catch((err) => {
        this.host.ctx.logger?.warn?.(
          `[workmate][topic-board] debounced refresh failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(chatId, { timer, botId, mode: publisher ? 'both' : 'tab' })
  }

  private suppressPendingCard(chatId: string): void {
    const pending = this.debounceTimers.get(chatId)
    if (pending) pending.mode = 'tab'
  }

  private cancelPendingDebounce(chatId: string): void {
    const timer = this.debounceTimers.get(chatId)?.timer
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(chatId)
    }
  }

  isRemoving(chatId: string, botId: string): boolean {
    if (!this.removals.size) return false
    const ownerId = this.resolveMaintainer(chatId, botId, 'enable') ?? botId
    return this.conflictsWithPendingRemoval(chatId, botId, ownerId)
  }

  private conflictsWithPendingRemoval(chatId: string, botId: string, ownerId: string, token?: symbol): boolean {
    for (const removal of this.removals) {
      if (removal.token === token) continue
      if (conflictsWithRemoval(removal, chatId, botId, ownerId)) return true
    }
    return false
  }

  // Reserve before the first await, including chats with no persisted card yet.
  // Only this deletion's cleanup may enter the reserved queues until commit.
  beginRemoval(botId: string, chatId?: string) {
    const { store } = this.host
    const chatIds = new Set(chatId ? [chatId] : store.listGroups(botId).map((group) => group.chatId))
    if (!chatId) {
      for (const board of store.topicBoardRepo.listBoards(botId, { includeBoundGroups: true })) chatIds.add(board.chatId)
    }
    const token = Symbol()
    const removal = { token, chatIds, botId: chatId ? undefined : botId }
    for (const task of this.activeTasks) {
      if (conflictsWithRemoval(removal, task.chatId, task.botId, task.ownerId)) return null
    }
    for (const pending of this.removals) {
      if (pending.botId === botId || [...chatIds].some((id) => pending.chatIds.has(id))) return null
    }
    for (const [id, pending] of this.debounceTimers) {
      if (chatIds.has(id) || removal.botId === pending.botId) this.cancelPendingDebounce(id)
    }
    this.removals.add(removal)
    return {
      unpinBoard: (id: string, bot: string) => this.unpinBoard(id, bot, token),
      removeChatTab: (id: string, bot: string) => this.removeChatTab(id, bot, token),
      release: () => this.removals.delete(removal),
    }
  }

  private enqueueChatTask<T>(
    chatId: string,
    botId: string,
    task: (ownerId: string) => Promise<T>,
    options: { token?: symbol; route?: 'sync' | 'direct' } = {},
  ): Promise<T | { ok: false; error: string }> {
    const busy = { ok: false as const, error: '正在删除数字伙伴或解绑群聊，请稍后重试' }
    const resolveOwner = () => {
      if (options.route === 'direct') return botId
      if (options.route) return this.resolveMaintainer(chatId, botId, options.route)
      return this.resolveTopicOwnerBotId(chatId, botId)
    }
    const initial = resolveOwner() ?? botId
    if (this.conflictsWithPendingRemoval(chatId, botId, initial, options.token)) return Promise.resolve(busy)
    const activity = { chatId, botId, ownerId: initial }
    this.activeTasks.add(activity)
    const prev = this.chatQueues.get(chatId) ?? Promise.resolve()
    const run = prev.then(async () => {
      // Recheck after debounce and queueing, then execute with exactly that identity.
      const ownerId = resolveOwner()
      if (ownerId === undefined) return { ok: false as const, error: '没有可用的在群看板维护者，请检查群配置后重试' }
      if (this.conflictsWithPendingRemoval(chatId, botId, ownerId, options.token)) return busy
      activity.ownerId = ownerId
      return task(ownerId)
    }).finally(() => {
      this.activeTasks.delete(activity)
      if (this.chatQueues.get(chatId) === tail) this.chatQueues.delete(chatId)
    })
    // Continue the queue on failure. The caller still receives the original rejection.
    const tail = run.then(() => undefined, () => undefined)
    this.chatQueues.set(chatId, tail)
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
    const pending = this.debounceTimers.get(chatId)
    return this.enqueueChatTask(chatId, fallbackBotId, ownerId => {
      // Only an admitted sync replaces the earlier refresh, never a newer topic change.
      if (pending) {
        pending.mode = 'superseded'
        if (this.debounceTimers.get(chatId) === pending) this.cancelPendingDebounce(chatId)
      }
      return this.performSyncBoard(chatId, ownerId, options, true)
    }, { route: 'sync' })
  }

  private async performSyncBoard(
    chatId: string,
    ownerBotId: string,
    options: BoardSyncOptions,
    explicit = false,
  ): Promise<TopicBoardSyncResult> {
    if (this.isInactive()) return { ok: false, error: '服务已停止' }

    const transport = this.host.getTransport(ownerBotId)
    const result = await this.syncBoardCard(chatId, ownerBotId, transport, options)
      .finally(() => this.refreshChatTab(chatId, ownerBotId, explicit))
    if (!result.ok || !transport) return result
    return this.interruptedWrite({ chatId, botId: ownerBotId, transport }) ?? result
  }

  private async syncBoardCard(
    chatId: string, ownerBotId: string, transport: LarkBotTransport | undefined, options: BoardSyncOptions,
  ): Promise<TopicBoardSyncResult> {
    const ownerBot = this.host.store.getBot(ownerBotId)
    if (!ownerBot) return { ok: false, error: `未找到主控数字伙伴 ${ownerBotId}` }

    const repo = this.host.store.topicBoardRepo
    const existing = repo.getBoard(chatId)
    if (!transport) {
      const err = `主控数字伙伴「${ownerBot.name}」当前未连接飞书，暂无法更新群顶看板`
      repo.recordError(chatId, existing?.botId ?? ownerBot.id, err, this.nowMs())
      return { ok: false, error: err }
    }

    const ownerGroup = this.loadEffectiveGroup(ownerBot.id, chatId)
    const card = this.buildBoardCard(chatId, ownerBot, ownerGroup)
    const nowMs = this.nowMs()
    const writer = { chatId, botId: ownerBot.id, transport }
    const blocked = this.interruptedWrite(writer)
    if (blocked) return blocked
    const senderAppId = ownerBot.larkAppId
    const sender = existing?.boardMessageId
      ? repo.boardSenderStatus(chatId, existing.boardMessageId, ownerBot.id, senderAppId)
      : 'different'
    let patched = false
    if (
      existing?.boardMessageId &&
      !options.forceNewCard &&
      sender !== 'different' &&
      (existing.boardCreatedAtMs === undefined || nowMs - existing.boardCreatedAtMs < this.rollCardAgeMs)
    ) {
      try {
        await transport.patchMessageCard(existing.boardMessageId, card, { throwOnError: true })
        patched = true
      } catch (err) {
        const interrupted = this.interruptedWrite(writer)
        if (interrupted) return interrupted
        const { code } = describeLarkApiError(err)
        const invalidCard = code === '230011' || code === '230031' || code === '230110'
        // An explicit Pin can recover an old card once. A verified sender's
        // permission failure, background refresh or timeout never authorizes this.
        const recoverLegacy = options.ensurePin && sender === 'unknown' && code === '230027'
        if (!invalidCard && !recoverLegacy) {
          const error = `更新原卡片失败（${formatBoardOperationError(err)}），已保留原卡，请稍后重试`
          repo.recordPatchError(chatId, existing.boardMessageId, ownerBot.id, senderAppId, error)
          return { ok: false, error }
        }
      }
    }

    let result: TopicBoardSyncResult
    if (patched && existing?.boardMessageId) {
      const interrupted = this.interruptedWrite(writer)
      if (interrupted) return interrupted
      const board = repo.recordSuccessfulPatch(chatId, existing.boardMessageId, ownerBot.id, senderAppId, nowMs)
      if (!board) return { ok: false, error: '原看板已变更，请重试' }
      result = {
        ok: true,
        action: 'patched',
        messageId: existing.boardMessageId,
        pinnedMode: existing.pinnedMode,
        board,
      }
    } else {
      result = await this.sendFreshBoardCard({ writer, senderAppId, card, existing, nowMs })
    }
    if (!result.ok || !result.messageId) return result
    if (!patched || options.ensurePin) return this.ensureBoardPin(writer, result.messageId, result)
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

  // Both surfaces share one queue entry. A failed or absent card never authorizes a new Tab.
  private async refreshChatTab(chatId: string, publisherId?: string, explicit = false): Promise<void> {
    if (this.isInactive() || this.isTabClosing(chatId)) return
    try {
      const repo = this.host.store.topicBoardRepo
      const board = repo.getBoard(chatId)
      if (!board?.chatTabUrl) return
      const pending = repo.pendingTabOperation(chatId)
      if (pending?.operation === 'delete') return
      const botId = repo.tabActor(chatId)?.botId ?? pending?.actor?.botId ?? publisherId
      if (!botId || !this.canSyncTab(botId, chatId, 'existing')) return
      const origin = this.host.getAdvertisedWebOrigin().trim()
      if (!origin || isLoopbackOrigin(origin)) return
      const freshTarget = this.host.buildPublicBoardUrl(origin, chatId)
      if (!freshTarget) return
      if (!explicit && !updateAddress(pending) && !repo.outstandingTabUpdates(chatId).length &&
          this.isBoardTabUrlFresh(board.chatTabUrl, freshTarget, chatId, this.nowMs())) return
      const result = await this.performSyncChatTab(chatId, botId, 'refresh')
      if (!result.ok) this.host.ctx.logger?.warn?.(`[workmate][topic-board] auto-renew chat tab failed: ${result.error}`)
    } catch (err) {
      // A Tab error must never replace a card's failure or success result.
      this.host.ctx.logger?.warn?.(`[workmate][topic-board] auto-renew chat tab failed: ${formatBoardOperationError(err)}`)
    }
  }

  private async sendFreshBoardCard(input: {
    readonly writer: BoardWriter
    readonly senderAppId: string
    readonly card: Record<string, unknown>
    readonly existing: ChatTopicBoardRecord | undefined
    readonly nowMs: number
  }): Promise<TopicBoardSyncResult> {
    const { writer, card, existing, nowMs } = input
    const { chatId, botId, transport } = writer
    const blocked = this.interruptedWrite(writer)
    if (blocked) return blocked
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
      const interrupted = this.interruptedWrite(writer)
      if (interrupted) return interrupted
      const readable = `发送群任务看板卡片失败：${formatBoardOperationError(err)}`
      this.host.store.topicBoardRepo.recordError(chatId, existing?.botId ?? botId, readable, nowMs)
      return { ok: false, error: readable }
    }
    if (!newMsgId) {
      const interrupted = this.interruptedWrite(writer)
      if (interrupted) return interrupted
      const readable = '发送群任务看板卡片未返回 message_id'
      this.host.store.topicBoardRepo.recordError(chatId, existing?.botId ?? botId, readable, nowMs)
      return { ok: false, error: readable }
    }

    let pinnedMode: TopicBoardPinnedMode = 'none'
    let warning: string | undefined
    // Keep an acknowledged card under its actual sender, even when this
    // connection can no longer issue the notice or Pin.
    if (!this.interruptedWrite(writer)) {
      try {
        await transport.putChatTopNotice(chatId, newMsgId)
        pinnedMode = 'top_notice'
      } catch (topErr) {
        warning = `群置顶不可用（${formatBoardOperationError(topErr)}）`
      }
    }

    const repo = this.host.store.topicBoardRepo
    if (existing?.boardMessageId && existing.pinnedMode === 'pin') {
      repo.trackPin(chatId, existing.boardMessageId, existing.boardSenderBotId ?? existing.botId)
    }
    const interrupted = this.interruptedWrite(writer)
    const board = repo.updateBoardMessage(chatId, {
      botId,
      boardMessageId: newMsgId,
      senderAppId: input.senderAppId,
      boardCreatedAtMs: nowMs,
      pinnedMode,
      lastSyncedAtMs: nowMs,
      lastError: interrupted?.error ?? warning ?? null,
      updatedAtMs: nowMs,
    })
    if (interrupted) return interrupted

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
    writer: BoardWriter,
    messageId: string,
    result: TopicBoardSyncResult,
  ): Promise<TopicBoardSyncResult> {
    const { chatId, botId, transport } = writer
    const repo = this.host.store.topicBoardRepo
    const blocked = this.interruptedWrite(writer)
    if (blocked) return blocked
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
      const interrupted = this.interruptedWrite(writer)
      const error = interrupted?.error ?? `消息 Pin 失败（${formatBoardOperationError(err)}）。请用 /tasks pin 重试`
      const board = repo.recordError(chatId, botId, error, this.nowMs())
      return interrupted ?? { ...result, ok: false, error, board }
    }

    // A real acknowledgement is still authoritative if the connection changed.
    // Keep both targets until a current publisher can confirm a replacement.
    const cleanup = await this.removeBoardPins(chatId, botId, { writer, messageId })
    const interrupted = cleanup.interrupted ?? this.interruptedWrite(writer)
    const warning = [result.warning, cleanup.warning && `${cleanup.warning}，请用 /tasks pin 重试`]
      .filter(Boolean)
      .join('。')
    const pinnedMode = result.pinnedMode === 'top_notice' ? 'top_notice' : 'pin'
    const board = repo.upsertBoard({
      chatId,
      botId,
      pinnedMode,
      lastError: interrupted?.error ?? (warning || null),
      updatedAtMs: this.nowMs(),
    })
    if (interrupted) return interrupted
    return { ...result, pinnedMode, board, ...(warning ? { warning } : {}) }
  }

  private cleanupWriter(chatId: string, targetId: string, fallbackId: string): BoardWriter | undefined {
    const connected = (botId: string) => {
      if (!botId || !this.canOperateInChat(chatId, botId)) return undefined
      const transport = this.host.getTransport(botId)
      return transport && { chatId, botId, transport }
    }
    // Select once before making a request. Never cycle through identities
    // in response to a permission denial.
    const preferred = connected(targetId) ?? connected(fallbackId)
    if (preferred) return preferred
    for (const group of this.host.store.listGroups()) {
      if (group.chatId !== chatId || !group.enabled) continue
      const writer = connected(group.botId)
      if (writer) return writer
    }
    return undefined
  }

  private async removeBoardPins(
    chatId: string,
    fallbackId: string,
    keep?: { writer: BoardWriter; messageId: string },
  ): Promise<{ warning?: string; interrupted?: BoardWriteInterruption }> {
    const repo = this.host.store.topicBoardRepo
    const label = keep ? '旧卡' : '看板'
    let warning: string | undefined
    const targets = repo.listPins(chatId, keep?.messageId)
    for (const { messageId, botId } of targets) {
      const publisherChanged = keep && this.interruptedWrite(keep.writer)
      if (publisherChanged) return { interrupted: publisherChanged }
      const writer = this.cleanupWriter(chatId, botId, fallbackId)
      if (!writer) {
        warning ??= `无法取消${label} Pin，未找到已连接飞书的在群数字伙伴`
        continue
      }
      const blocked = this.interruptedWrite(writer)
      if (blocked) return { interrupted: blocked }
      try {
        await writer.transport.unpinMessage(messageId)
      } catch (err) {
        const interrupted = this.interruptedWrite(writer)
        if (interrupted) return { interrupted }
        warning ??= `取消${label} Pin 失败（${formatBoardOperationError(err)}）`
        continue
      }
      repo.forgetPin(chatId, messageId)
      const interrupted = this.interruptedWrite(writer)
      if (interrupted) return { interrupted }
    }
    if (!warning && targets.length && repo.listPins(chatId, keep?.messageId).length) {
      warning = `仍有${label} Pin 待取消`
    }
    return warning ? { warning } : {}
  }

  unpinBoard(rawChatId: string, fallbackBotId = '', token?: symbol): Promise<TopicBoardSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    this.suppressPendingCard(chatId)
    return this.enqueueChatTask(chatId, fallbackBotId, async (ownerBotId) => {
      const repo = this.host.store.topicBoardRepo
      const existing = repo.getBoard(chatId)
      const targetBotId = existing?.botId || ownerBotId
      if (existing?.boardMessageId && existing.pinnedMode === 'pin') {
        repo.trackPin(chatId, existing.boardMessageId, existing.boardSenderBotId ?? targetBotId)
      }
      // Feishu only accepts a chat ID for notice deletion. The original notice
      // may have been replaced, so even the first attempt must leave it alone.
      const warning = existing?.pinnedMode === 'top_notice'
        ? '如群置顶仍是该看板，请群管理员手动取消置顶。'
        : undefined
      const cleanup = await this.removeBoardPins(chatId, ownerBotId || targetBotId)
      const error = cleanup.interrupted?.error ?? cleanup.warning
      if (error) {
        // Only tracked targets remain outstanding. Do not re-add an already
        // removed current Pin if a different, older Pin failed to clear.
        const board = repo.upsertBoard({
          chatId,
          botId: targetBotId,
          pinnedMode: existing?.pinnedMode === 'top_notice' ? 'top_notice' : 'none',
          lastError: error,
          updatedAtMs: this.nowMs(),
        })
        return { ok: false, error, warning, board }
      }

      const board = repo.clearBoardMessage(chatId, {
        botId: ownerBotId,
        lastError: null,
        updatedAtMs: this.nowMs(),
      })
      return { ok: true, action: 'unpinned', pinnedMode: 'none', board, warning }
    }, { token, route: 'direct' })
  }

  /**
   * Idempotently creates or updates the group's Feishu Chat Tab pointing to
   * `/workmate/chat-board?chat=<chatId>&ticket=<hmac>`. Refuses loopback origins.
   */
  syncChatTab(rawChatId: string, fallbackBotId: string): Promise<TopicChatTabSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    if (this.isTabClosing(chatId)) return Promise.resolve({ ok: false, error: '正在移除群标签页，请稍后重试' })
    return this.enqueueChatTask(chatId, fallbackBotId, () => this.performSyncChatTab(chatId, fallbackBotId))
  }

  private activeTabBinding(botId: string, chatId: string): LarkGroupConfig | undefined {
    if (!this.host.store.getGroup(botId, chatId)?.enabled) return undefined
    const group = this.loadEffectiveGroup(botId, chatId)
    return group?.enabled ? group : undefined
  }

  private canSyncTab(botId: string, chatId: string, mode: 'initial' | 'existing'): boolean {
    if (mode === 'initial') {
      // Initial mounting can precede discovery and creation of the group binding.
      const group = this.loadEffectiveGroup(botId, chatId)
      return group?.enabled !== false && group?.topicChatTabEnabled !== 'off'
    }
    const bot = this.host.store.getBot(botId)
    const group = this.activeTabBinding(botId, chatId)
    return Boolean(bot && group && resolveEffectiveTopicChatTabEnabled(bot, group))
  }

  private async performSyncChatTab(
    chatId: string,
    fallbackBotId: string,
    source: 'explicit' | 'refresh' = 'explicit',
  ): Promise<TopicChatTabSyncResult> {
    const repo = this.host.store.topicBoardRepo
    const nowMs = this.nowMs()
    let ownerBotId = fallbackBotId
    try {
      const original = readTabTarget(repo, chatId)
      if (source === 'refresh' && !original) return { ok: false, error: '未核实原群标签页，已跳过续签' }
      ownerBotId = original?.actor?.botId ?? this.resolveTopicOwnerBotId(chatId, fallbackBotId)
      if (source === 'explicit' && original?.actor && ownerBotId !== fallbackBotId) {
        return { ok: false, error: '群标签页已由其他伙伴维护，请使用原群绑定的原应用重试' }
      }
      repo.takeTabCheck(chatId)
      if (original?.operation === 'delete') return { ok: false, error: PENDING_DELETE }
      const origin = this.host.getAdvertisedWebOrigin().trim()
      if (!origin || isLoopbackOrigin(origin)) {
        const error =
          '当前服务访问地址为本机回环地址，无法挂载到飞书群顶栏标签页。请先配置公网或局域网可访问的 publicBaseUrl。'
        repo.recordTabError(chatId, ownerBotId, error, nowMs)
        return { ok: false, code: 'loopback_origin', error }
      }

      const url = this.host.buildPublicBoardUrl(origin, chatId)
      if (!url) {
        const error = '无法生成只读任务看板链接，请检查服务访问地址配置。'
        repo.recordTabError(chatId, ownerBotId, error, nowMs)
        return { ok: false, code: 'not_configured', error }
      }

      const transport = this.host.getTransport(ownerBotId)
      if (!transport) {
        const error = `数字伙伴 ${ownerBotId} 当前未连接飞书，暂无法同步群顶栏标签页`
        repo.recordTabError(chatId, ownerBotId, error, nowMs)
        return { ok: false, code: 'transport_offline', error }
      }

      return await this.syncTabTarget({ chatId, botId: ownerBotId, transport }, original, origin, url, nowMs)
    } catch (err) {
      const scopeHint = describeLarkApiError(err).code === '99991672'
        ? '（请确认应用已开通 im:chat.tabs:read 与 im:chat.tabs:write_only 权限）' : ''
      const error = `同步飞书群顶栏标签页失败${scopeHint}：${formatBoardOperationError(err)}`
      if (!this.isInactive()) repo.recordTabError(chatId, ownerBotId, error, nowMs)
      return { ok: false, code: 'lark_api_error', error }
    }
  }

  private async syncTabTarget(
    writer: BoardWriter, original: TabTarget | undefined, origin: string, url: string, nowMs: number,
  ): Promise<TopicChatTabSyncResult> {
    const { chatId, botId: ownerBotId, transport } = writer
    const repo = this.host.store.topicBoardRepo
    const actor = { chatId, botId: ownerBotId, appId: transport.state?.larkAppId }
    const interrupted = () => {
      if (this.isTabClosing(chatId)) return { ok: false, error: '正在移除群标签页，请稍后重试' }
      if (this.isInactive()) return { ok: false, error: '服务已停止' }
      if (!this.canSyncTab(ownerBotId, chatId, original ? 'existing' : 'initial')) {
        return { ok: false, error: '本群绑定或标签页已停用，请重新开启后再试' }
      }
      const blocked = this.interruptedWrite(writer)
      if (blocked) return blocked
      checkTabActor(actor, { chatId, botId: ownerBotId, appId: transport.state.larkAppId })
    }
    const unavailable = interrupted()
    if (unavailable) return unavailable
    checkTabActor(original?.actor, actor)
    const tabs = await transport.listChatTabs(chatId)
    const blocked = interrupted()
    if (blocked) return blocked
    checkTabTarget(repo, actor, original)
    const matched = findBoardTab(tabs, chatId, origin, original)
    if (original && !matched) return { ok: false, error: missingTabMessage(original) }
    const updateUrl = updateAddress(original)
    // A superseded write may have landed late. Always restore the current destination.
    const late = original && matched?.url !== original.url && matched?.url !== updateUrl
    const fresh = !late && matched?.url && this.isBoardTabUrlFresh(matched.url, url, chatId, nowMs)
    const retryUrl = updateUrl && this.isBoardTabUrlFresh(updateUrl, url, chatId, nowMs) ? updateUrl : url
    const target = { tabName: DEFAULT_CHAT_TAB_NAME, url: fresh ? matched.url : retryUrl, isBuiltIn: true }
    let action: TopicChatTabSyncResult['action'] = 'unchanged'
    let tab = matched
    let evidence = original
    if (!matched || !fresh || matched.tabName !== target.tabName || !matched.isBuiltIn) {
      action = matched ? 'updated' : 'created'
      const receipt = matched
        ? await updateRemoteBoardTab(repo, transport, actor, original, matched, target)
        : await createBoardTab(repo, transport, actor, target)
      const stopped = interrupted()
      if (stopped) return stopped
      // A successful write alone doesn't confirm the client's opening mode.
      evidence = readTabTarget(repo, chatId)
      const confirmed = await transport.listChatTabs(chatId)
      const changed = interrupted()
      if (changed) return changed
      const id = matched?.tabId ?? receipt?.tabId
      checkTabTarget(repo, actor, evidence)
      tab = findBoardTab(confirmed, chatId, origin, evidence)
      if (!tab && evidence) return { ok: false, error: missingTabMessage(evidence) }
      if (id && tab?.tabId !== id) throw new Error('飞书未确认原标签页 ID，请核对后重试')
    }
    if (!tab?.tabId || tab.url !== target.url || !matchesInlineTab(tab, target.tabName)) {
      if (tab) recordTabArrival(repo, evidence, tab, target.tabName)
      throw new Error('飞书未确认原群标签页的内嵌配置，请稍后重试 /tasks tab')
    }
    const board = repo.updateBoardTab(chatId, {
      botId: ownerBotId, appId: actor.appId, chatTabId: tab.tabId, chatTabUrl: tab.url,
      outstanding: remainingUpdates(evidence, tab, target.tabName),
      lastSyncedAtMs: nowMs, lastError: null, updatedAtMs: nowMs,
    })
    return { ok: true, action, tabId: tab.tabId, url: tab.url, board }
  }

  isTabClosing(chatId: string): boolean {
    return this.closingTabs.has(chatId)
  }

  verifyTabOperation(chatId: string, botId: string, confirm?: TabConfirmation) {
    return this.enqueueChatTask(chatId, botId, async () => {
      try {
        const repo = this.host.store.topicBoardRepo
        const check = repo.takeTabCheck(chatId)
        const target = readTabTarget(repo, chatId)
        if (!target || (target.operation === 'legacy' && !target.receiptId?.trim())) {
          return { ok: false, error: '本群没有可核对的原标签记录，请先用原伙伴同步' }
        }
        const transport = this.host.getTransport(botId)
        if (!transport || !this.activeTabBinding(botId, chatId)) {
          return { ok: false, error: '请使用本群已绑定且在线的数字伙伴核对' }
        }
        const writer = { chatId, botId, transport }
        const unavailable = this.interruptedWrite(writer)
        if (unavailable) return unavailable
        const actor = { chatId, botId, appId: transport.state.larkAppId }
        checkTabActor(target.actor, actor)
        const tabs = await transport.listChatTabs(chatId)
        const blocked = this.interruptedWrite(writer)
        if (blocked) return blocked
        checkTabActor(actor, { chatId, botId, appId: transport.state.larkAppId })
        if (!this.activeTabBinding(botId, chatId)) return { ok: false, error: '群绑定已失效，请重新核对' }
        checkTabTarget(repo, actor, target)
        const found = findBoardTab(tabs, chatId, this.host.getAdvertisedWebOrigin(), target)
        if (found) {
          if (target.operation && target.operation !== 'create') {
            return { ok: false, error: '原标签仍可见，请重试同步或清理，不能确认已删除' }
          }
          repo.observePendingTab(chatId, target, found.tabId)
          return { ok: false, error: '群标签页已经可见，请重试同步或清理，不可确认未创建' }
        }
        return verifyMissingTab(repo, actor, target, this.nowMs(), check, confirm)
      } catch (err) {
        return { ok: false, error: `群标签页核对失败：${formatBoardOperationError(err)}` }
      }
    }, { route: 'direct' })
  }

  async removeChatTab(
    rawChatId: string, fallbackBotId = '', intent?: symbol | 'if-unused',
  ): Promise<TopicChatTabSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return { ok: false, error: '无效的群聊 ID' }
    if (this.isTabClosing(chatId)) return { ok: false, error: '正在移除群标签页，请稍后重试' }
    // Reserve synchronously, including while queued behind an in-flight creation.
    this.closingTabs.add(chatId)
    try {
      const token = typeof intent === 'symbol' ? intent : undefined
      return await this.enqueueChatTask(chatId, fallbackBotId, ownerBotId =>
        this.performRemoveChatTab(chatId, ownerBotId, intent, fallbackBotId), { token })
    } finally {
      this.closingTabs.delete(chatId)
    }
  }

  private async performRemoveChatTab(
    chatId: string, ownerBotId: string, intent: symbol | 'if-unused' | undefined, fallbackBotId: string,
  ): Promise<TopicChatTabSyncResult> {
    const repo = this.host.store.topicBoardRepo
    const existing = repo.getBoard(chatId)
    repo.takeTabCheck(chatId)
    const target = readTabTarget(repo, chatId)
    if (!target && !existing?.chatTabId && !existing?.chatTabUrl) return { ok: true, action: 'removed', board: existing }
    const expected = target?.actor
    const botId = expected?.botId ?? ownerBotId
    const transport = this.host.getTransport(botId)
    if (!transport) {
      return { ok: false, code: 'transport_offline', error: '原飞书连接不可用，尚未移除群标签页，请稍后重试' }
    }
    const writer = { chatId, botId, transport }
    const nowMs = this.nowMs()
    try {
      const unavailable = this.interruptedWrite(writer)
      if (unavailable) return unavailable
      const actor = { chatId, botId, appId: transport.state.larkAppId }
      checkTabActor(expected, actor)
      const tabs = await transport.listChatTabs(chatId)
      const blocked = this.interruptedWrite(writer)
      if (blocked) return blocked
      checkTabActor(actor, { chatId, botId, appId: transport.state.larkAppId })
      checkTabTarget(repo, actor, target)
      const excluded = intent === 'if-unused' ? undefined : fallbackBotId
      if (inspectChatTopicSurfaceState(this.host.store, chatId, excluded).anyChatTabEnabled) {
        if (typeof intent === 'symbol' && expected?.botId === fallbackBotId) {
          return { ok: false, error: TAB_MAINTAINER_REQUIRED }
        }
        return { ok: true, action: 'unchanged', board: existing }
      }
      const tab = findBoardTab(tabs, chatId, this.host.getAdvertisedWebOrigin(), target)
      if (!target || !tab?.url) {
        const error = target ? missingTabMessage(target) : '未核实原群标签页的 ID 和地址，已保留目标。请等原标签可见后重试'
        return { ok: false, error }
      }
      const deletion = { operation: 'delete' as const, actor, receiptId: tab.tabId, url: tab.url }
      const release = this.host.store.configRepo.reserveTabDeletion(chatId)
      try {
        repo.beginTabWrite(chatId, botId, deletion, target.outstanding)
        await transport.deleteChatTabs(chatId, [tab.tabId])
      } finally {
        release()
      }
      const interrupted = this.interruptedWrite(writer)
      if (interrupted) return interrupted
      checkTabActor(actor, { chatId, botId, appId: transport.state.larkAppId })
      checkTabTarget(repo, actor, { ...deletion, outstanding: target.outstanding })
      const board = repo.clearBoardTab(chatId, { botId: ownerBotId, lastError: null, updatedAtMs: nowMs })
      return { ok: true, action: 'removed', board }
    } catch (err) {
      const hint = repo.pendingTabOperation(chatId)?.operation === 'delete' ? '。' + PENDING_DELETE : ''
      const error = `移除飞书群顶栏标签页失败：${formatBoardOperationError(err)}${hint}`
      repo.recordTabError(chatId, botId, error, nowMs)
      return { ok: false, code: 'lark_api_error', error }
    }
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

    const ownerBotId = this.resolveTopicOwnerBotId(parsed.chatId, action.botId)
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
      if (updated?.status !== 'done') return { toast: '保存完成状态失败，请稍后重试', toastType: 'error' }
      await this.host.unbindTopicSession?.(updated).catch(() => {
        // Best-effort archive of any active session bound to the completed topic.
      })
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

    // Feishu patches the returned card directly. The Tab may still need renewal.
    this.suppressPendingCard(chatId)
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
