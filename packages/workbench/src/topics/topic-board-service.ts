import type { Context } from '@deepseek-ai/cordis'
import {
  buildFeishuThreadAppLink,
  buildLiveTopicBoardCard,
  describeLarkApiError,
  findUpdatedChatTab,
  isGroupEnabled,
  redactSecretsAndPii,
  resolveEffectiveCardBot,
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
import { boardSessionIds, boardText } from './topic-board-privacy.js'
import {
  parseViewerTicketV2ExpiryMs,
  verifyScopedViewerTicketV2,
} from '../session-viewer.js'
import type { ChatTopicBoardRecord, TopicBoardPinnedMode } from '../storage/topic-board-repo.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'
import type { LarkBridgeStore } from '../store.js'
import { inspectChatTopicSurfaceState } from './topic-surface-state.js'
import { BOARD_TICKET_DOMAIN, WORKMATE_CHAT_BOARD_PATH, WORKMATE_CHAT_TASKS_PATH } from './topic-board-viewer.js'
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

interface TabWriter extends BoardWriter {
  readonly appId: string
  /** Background work is restricted to the registration observed before queueing. */
  readonly existing?: ChatTopicBoardRecord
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

function tabMatchesChatBoard(tab: LarkChatTab, chatId: string, origin: string, storedUrl?: string): boolean {
  if (tab.tabType !== 'url' || !tab.url) return false
  const parsed = URL.parse(tab.url)
  return Boolean(parsed && !parsed.username && !parsed.password &&
    (parsed.origin === URL.parse(origin)?.origin || (storedUrl && parsed.origin === URL.parse(storedUrl)?.origin)) &&
    (parsed.pathname === WORKMATE_CHAT_BOARD_PATH || parsed.pathname === WORKMATE_CHAT_TASKS_PATH) &&
    parsed.searchParams.get('chat') === chatId)
}

/**
 * Orchestrates each group's single living Feishu task board card (2s debounced
 * in-place `patch`, 13-day automatic card rolling, independent message Pin and
 * group notice, unique owner enforcement, Fail-Closed card callbacks)
 * and optional Feishu Chat Tab binding.
 */
export class TopicBoardService {
  private readonly debounceTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; botId: string }>()
  private readonly activeTasks = new Set<{ chatId: string; botId: string; ownerId: string }>()
  private readonly removals = new Set<BoardRemoval>()
  private readonly chatQueues = new Map<string, Promise<void>>()
  private readonly memberAuthCache = new Map<
    string,
    { readonly memberIds: ReadonlySet<string>; readonly expiresAtMs: number }
  >()
  private readonly unsubscribeTopicChanges: () => void
  private disposed = false
  private tabCheckInFlight = false
  private tabReadyPending = false
  private nextTabCheckAtMs = 0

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
    this.tabReadyPending = false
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

  /**
   * Schedules a debounced (2s) single-chat board refresh. Repeated topic mutations
   * within the debounce window coalesce into one `patchMessageCard` call.
   */
  scheduleRefresh(rawChatId: string, fallbackBotId: string): void {
    if (this.isInactive()) return
    const chatId = rawChatId.trim()
    if (!chatId) return
    this.cancelPendingDebounce(chatId)
    const botId = this.resolveMaintainer(chatId, fallbackBotId, 'refresh')
    if (!botId || this.conflictsWithPendingRemoval(chatId, botId, botId)) return

    const timer = setTimeout(() => {
      this.debounceTimers.delete(chatId)
      if (this.isInactive()) return
      void this.enqueueChatTask(
        chatId, botId, (ownerId) => this.performSyncBoard(chatId, ownerId, {}), { route: 'refresh' },
      ).catch((err) => {
        this.host.ctx.logger?.warn?.(
          `[workmate][topic-board] debounced refresh failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }, this.debounceMs)
    timer.unref?.()
    this.debounceTimers.set(chatId, { timer, botId })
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
      for (const board of store.topicBoardRepo.listBoards(botId)) chatIds.add(board.chatId)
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
    options: { token?: symbol; route?: 'refresh' | 'sync' | 'fixed' } = {},
  ): Promise<T | { ok: false; error: string }> {
    const busy = { ok: false as const, error: '正在删除数字伙伴或解绑群聊，请稍后重试' }
    const resolveOwner = () => {
      if (options.route === 'fixed') return botId
      if (options.route) return this.resolveMaintainer(chatId, botId, options.route)
      return this.resolveTopicOwnerBotId(chatId, botId)
    }
    const initial = options.route === 'refresh' ? botId : resolveOwner() ?? botId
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
    // Keep current work visible even if there is a large backlog to verify.
    for (const status of ['failed', 'unverified'] as const) {
      const limit = MAX_BOARD_OPEN_ITEMS - openTopics.length
      if (limit && counts[status]) openTopics.push(...this.host.store.topicRepo.listTopicsByChat(chatId, { status, limit }))
    }
    const doneTopics = this.host.store.topicRepo.listTopicsByChat(chatId, {
      status: 'done',
      limit: MAX_BOARD_DONE_ITEMS,
    })

    const cardBot = resolveEffectiveCardBot(ownerBot, ownerGroup)
    const allowed = cardBot.dshSessionLinkInCard
      ? boardSessionIds(this.host.store, chatId, [...openTopics, ...doneTopics], 'card')
      : undefined
    const toCardItem = (topic: ChatTopicRecord): LiveTopicBoardCardItem => {
      const topicOwner = this.host.store.getBot(topic.ownerBotId)
      const threadUrl = buildFeishuThreadAppLink(chatId, topic.threadId)
      const sessionUrl =
        topic.latestSessionId && allowed?.has(topic.latestSessionId)
          ? this.host.sessionWebUrl(topic.latestSessionId)
          : undefined
      return {
        topicAnchor: topic.topicAnchor,
        title: boardText(topic.title || '未命名话题'),
        status: topic.status,
        ...(topicOwner?.name ? { ownerName: boardText(topicOwner.name) } : {}),
        ...(topic.creatorName ? { creatorName: boardText(topic.creatorName) } : {}),
        ...(topic.lastActorName ? { lastActorName: boardText(topic.lastActorName) } : {}),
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
      ...(ownerGroup?.chatName ? { chatName: boardText(ownerGroup.chatName) } : {}),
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
    return this.enqueueChatTask(
      chatId, fallbackBotId, (ownerId) => this.performSyncBoard(chatId, ownerId, options), { route: 'sync' },
    )
  }

  private async performSyncBoard(
    chatId: string,
    ownerBotId: string,
    options: BoardSyncOptions,
  ): Promise<TopicBoardSyncResult> {
    if (this.isInactive()) return { ok: false, error: '服务已停止' }

    const ownerBot = this.host.store.getBot(ownerBotId)
    if (!ownerBot) return { ok: false, error: `未找到主控数字伙伴 ${ownerBotId}` }

    const repo = this.host.store.topicBoardRepo
    const existing = repo.getBoard(chatId)
    const transport = this.host.getTransport(ownerBot.id)
    if (!transport) {
      const err = `主控数字伙伴「${ownerBot.name}」当前未连接飞书，暂无法更新群顶看板`
      if (existing?.boardMessageId) {
        repo.recordPatchError(chatId, existing.boardMessageId, ownerBot.id, ownerBot.larkAppId, err)
      } else {
        repo.recordError(chatId, ownerBot.id, err, this.nowMs())
      }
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
          const error = `更新原卡片失败（${formatBoardCardError(err)}），已保留原卡，请稍后重试`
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
    if (!patched || options.ensurePin) {
      result = await this.ensureBoardPin(writer, result.messageId, result)
    }
    if (!result.ok) return result
    const interrupted = this.interruptedWrite(writer)
    if (interrupted) return interrupted
    // The Pin already holds this chat's queue. Its writer need not own the tab.
    const tab = this.resolveTabMaintainer(result.board)
    if (tab) await this.maybeRefreshChatTab(tab)
    return this.interruptedWrite(writer) ?? result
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
      existingParsed.username || existingParsed.password ||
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

  private taskTabUrl(origin: string, chatId: string): string | undefined {
    // Pin cards keep their existing URL. Only tabs move to the task page.
    const boardUrl = this.host.buildPublicBoardUrl(origin, chatId)
    if (!boardUrl) return undefined
    const url = new URL(boardUrl)
    url.pathname = WORKMATE_CHAT_TASKS_PATH
    return url.href
  }

  private tabEnabled(botId: string, chatId: string): boolean {
    const { store } = this.host
    const bot = store.getBot(botId)
    if (!bot?.enabled || !store.getGroup(botId, chatId) || !store.isBotInChat(botId, chatId)) return false
    const group = this.loadEffectiveGroup(botId, chatId)
    return isGroupEnabled(bot, group) && resolveEffectiveTopicChatTabEnabled(bot, group)
  }

  private tabWriter(chatId: string, botId: string, existing?: ChatTopicBoardRecord): TabWriter | undefined {
    const transport = this.host.getTransport(botId)
    if (!transport) return undefined
    return { chatId, botId, transport, appId: transport.state.larkAppId, existing }
  }

  private resolveTabMaintainer(board?: ChatTopicBoardRecord): TabWriter | undefined {
    if (!board?.chatTabId && !board?.chatTabUrl) return undefined
    // Tab metadata preserves the Pin owner. Prefer it only if it can maintain the tab too.
    const { chatId } = board
    const ids = this.host.store.listBots().map(bot => bot.id).sort()
    for (const botId of new Set([board.botId, ...ids])) {
      if (!this.tabEnabled(botId, chatId)) continue
      const writer = this.tabWriter(chatId, botId, board)
      if (writer && !this.tabConnectionError(writer)) return writer
    }
    return undefined
  }

  private tabConnectionError(writer: TabWriter): BoardWriteInterruption | undefined {
    const blocked = this.interruptedWrite(writer)
    if (blocked) return blocked
    const state = writer.transport.state
    if (state.connected === false || state.enabled === false || state.larkAppId !== writer.appId) {
      return { ok: false, error: '标签页维护者的飞书连接已变更，请重试' }
    }
    return undefined
  }

  private interruptedTabWrite(
    writer: TabWriter,
    phase: 'queued' | 'in-flight',
    registration = writer.existing,
  ): TopicChatTabSyncResult | undefined {
    const blocked = this.tabConnectionError(writer)
    const { chatId, botId, existing } = writer
    if (blocked || (phase === 'queued' && !existing)) return blocked
    if (existing && (!this.tabEnabled(botId, chatId) || this.conflictsWithPendingRemoval(chatId, botId, botId))) {
      return { ok: false, error: '群标签页维护配置已变更，已停止更新' }
    }
    const current = this.host.store.topicBoardRepo.getBoard(chatId)
    if (current?.chatTabId !== registration?.chatTabId || current?.chatTabUrl !== registration?.chatTabUrl) {
      // A Pin refresh ahead of this scan can replace the registration before the first request.
      if (phase === 'queued') return { ok: true, action: 'unchanged' }
      return { ok: false, error: '群标签页已变更，已停止更新' }
    }
    return undefined
  }

  /** Check persisted tabs independently of Pin card activity, including tab-only groups. */
  async maintainChatTabs(reason: 'periodic' | 'ready' = 'periodic'): Promise<void> {
    if (this.isInactive()) return
    if (this.tabCheckInFlight) {
      if (reason === 'ready') this.tabReadyPending = true
      return
    }
    if (reason === 'periodic' && this.nowMs() < this.nextTabCheckAtMs) return
    this.tabCheckInFlight = true
    let failure: { error: unknown } | undefined
    try {
      do {
        // Consume one burst per pass. A connection can also recover during this catch-up.
        this.tabReadyPending = false
        try {
          await this.scanChatTabs()
        } catch (error) {
          // Surface the first failure after servicing any ready signal that arrived during the pass.
          failure ??= { error }
        }
      } while (this.tabReadyPending && !this.isInactive())
      if (failure) throw failure.error
    } finally {
      this.tabReadyPending = false
      this.tabCheckInFlight = false
    }
  }

  private async scanChatTabs(): Promise<void> {
    const origin = this.host.getAdvertisedWebOrigin().trim()
    if (!origin || isLoopbackOrigin(origin)) return
    for (const board of this.host.store.topicBoardRepo.listBoards()) {
      if (this.isInactive()) return
      const tab = this.resolveTabMaintainer(board)
      if (!tab) continue
      await this.enqueueChatTask(tab.chatId, tab.botId, () => this.maybeRefreshChatTab(tab), { route: 'fixed' })
    }
    this.nextTabCheckAtMs = this.nowMs() + 12 * 60 * 60_000
  }

  private async maybeRefreshChatTab(tab: TabWriter): Promise<void> {
    try {
      const result = await this.performSyncChatTab(tab)
      if (!result.ok) this.host.ctx.logger?.warn?.('[workmate][topic-board] 群任务标签页更新失败，请检查群配置')
    } catch (err) {
      // Non-critical background tab renewal: never fail the primary board card sync.
      this.host.ctx.logger?.warn?.(
        `[workmate][topic-board] auto-renew chat tab failed: ${redactSecretsAndPii(formatLarkBoardError(err))}`,
      )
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
      const readable = `发送群任务看板卡片失败：${formatBoardCardError(err)}`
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
        warning = `群置顶不可用（${formatBoardCardError(topErr)}）`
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
      const error = interrupted?.error ?? `消息 Pin 失败（${formatBoardCardError(err)}）。请用 /tasks pin 重试`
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
        warning ??= `取消${label} Pin 失败（${formatBoardCardError(err)}）`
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
    this.cancelPendingDebounce(chatId)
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
    }, { token, route: 'fixed' })
  }

  /**
   * Idempotently creates or updates the group's Feishu Chat Tab pointing to
   * `/workmate/tasks?chat=<chatId>&ticket=<hmac>`. Refuses loopback origins.
   */
  syncChatTab(rawChatId: string, botId: string): Promise<TopicChatTabSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    // An explicit first publication may precede a saved group configuration.
    return this.enqueueChatTask(chatId, botId, () => this.performSyncChatTab({ chatId, botId }), { route: 'fixed' })
  }

  private async performSyncChatTab(
    target: TabWriter | Pick<BoardWriter, 'chatId' | 'botId'>,
  ): Promise<TopicChatTabSyncResult> {
    if (this.isInactive()) return { ok: false, error: '服务已停止' }
    const { chatId, botId } = target
    const repo = this.host.store.topicBoardRepo
    const nowMs = this.nowMs()
    const fail = (code: NonNullable<TopicChatTabSyncResult['code']>, error: string): TopicChatTabSyncResult => {
      repo.saveTabResult({ chatId, botId, lastError: error, updatedAtMs: nowMs })
      return { ok: false, code, error }
    }
    const origin = this.host.getAdvertisedWebOrigin().trim()
    if (!origin || isLoopbackOrigin(origin)) {
      if ('transport' in target) return { ok: true, action: 'unchanged' }
      return fail('loopback_origin', '当前服务访问地址为本机回环地址，无法挂载到飞书群顶栏标签页。请先配置公网或局域网可访问的 publicBaseUrl。')
    }
    const writer = 'transport' in target ? target : this.tabWriter(chatId, botId)
    if (!writer) return fail('transport_offline', '数字伙伴当前未连接飞书，暂无法同步群顶栏标签页')
    const blocked = this.interruptedTabWrite(writer, 'queued')
    if (blocked) return blocked
    const { transport, existing } = writer
    const url = this.taskTabUrl(origin, chatId)
    if (!url) return fail('not_configured', '无法生成只读任务看板链接，请检查服务访问地址配置。')
    if (existing && this.isBoardTabUrlFresh(existing.chatTabUrl, url, chatId, nowMs)) {
      return { ok: true, action: 'unchanged' }
    }
    // Explicit sync may mount a tab before opt-in, but must still protect the registration it read.
    const registration = existing ?? repo.getBoard(chatId)
    const interrupted = () => this.interruptedTabWrite(writer, 'in-flight', registration)
    const save = (
      action: 'created' | 'updated' | 'unchanged',
      tabId: string | undefined,
      target: string,
    ): TopicChatTabSyncResult => {
      const stopped = interrupted()
      if (stopped) return stopped
      const board = repo.saveTabResult({
        chatId, botId, ...(tabId ? { chatTabId: tabId } : {}), chatTabUrl: target,
        lastSyncedAtMs: nowMs, lastError: null, updatedAtMs: nowMs,
      })
      return { ok: true, action, ...(tabId ? { tabId } : {}), url: target, ...(board ? { board } : {}) }
    }

    try {
      const tabs = await transport.listChatTabs(chatId)
      const stopped = interrupted()
      if (stopped) return stopped
      const matches = (tab: LarkChatTab) => tabMatchesChatBoard(tab, chatId, origin, registration?.chatTabUrl)
      // A missing registered tab is not permission to adopt another tab or recreate it.
      const matched = tabs.find(t => t.tabId === registration?.chatTabId && matches(t)) ??
        (existing?.chatTabId ? undefined : tabs.find(matches))
      if (!matched) {
        if (existing) return { ok: true, action: 'unchanged' }
        const created = await transport.createChatTab(chatId, { tabName: DEFAULT_CHAT_TAB_NAME, url })
        return save('created', created?.tabId, url)
      }
      if (matched.url && this.isBoardTabUrlFresh(matched.url, url, chatId, nowMs)) {
        return save('unchanged', matched.tabId, matched.url)
      }
      const updated = await transport.updateChatTab(chatId, {
        tabId: matched.tabId, tabName: matched.tabName || DEFAULT_CHAT_TAB_NAME, url,
      })
      if (!updated) {
        const stopped = interrupted()
        if (stopped) return stopped
      }
      const receipts = updated ? [updated] : await transport.listChatTabs(chatId)
      if (!findUpdatedChatTab(receipts, matched.tabId, url)) {
        return interrupted() ?? fail('lark_api_error', '飞书返回的标签页或链接与更新目标不一致，请重试')
      }
      return save('updated', matched.tabId, url)
    } catch (err) {
      return interrupted() ?? fail('lark_api_error',
        `同步飞书群顶栏标签页失败（请确认应用已开通 im:chat.tabs:read 与 im:chat.tabs:write_only 权限）：${formatLarkBoardError(err)}`)
    }
  }

  removeChatTab(rawChatId: string, fallbackBotId = '', token?: symbol): Promise<TopicChatTabSyncResult> {
    const chatId = rawChatId.trim()
    if (!chatId) return Promise.resolve({ ok: false, error: '无效的群聊 ID' })
    return this.enqueueChatTask(chatId, fallbackBotId, async (ownerBotId) => {
      const existing = this.host.store.topicBoardRepo.getBoard(chatId)
      const previous = existing?.botId ? this.host.getTransport(existing.botId) : undefined
      const transport = previous ?? this.host.getTransport(ownerBotId)
      const nowMs = this.nowMs()

      if (transport) {
        try {
          let tabId = existing?.chatTabId
          if (!tabId) {
            const tabs = await transport.listChatTabs(chatId)
            const origin = this.host.getAdvertisedWebOrigin()
            tabId = tabs.find(t => tabMatchesChatBoard(t, chatId, origin, existing?.chatTabUrl))?.tabId
          }
          if (tabId) {
            const writer = { chatId, botId: previous && existing ? existing.botId : ownerBotId, transport }
            const blocked = this.interruptedWrite(writer)
            if (blocked) return blocked
            await transport.deleteChatTabs(chatId, [tabId])
            const interrupted = this.interruptedWrite(writer)
            if (interrupted) return interrupted
          }
        } catch (err) {
          const error = `移除飞书群顶栏标签页失败：${formatLarkBoardError(err)}`
          this.host.store.topicBoardRepo.saveTabResult({ chatId, botId: ownerBotId, lastError: error, updatedAtMs: nowMs })
          return { ok: false, code: 'lark_api_error', error }
        }
      }

      const board = this.host.store.topicBoardRepo.clearBoardTab(chatId, {
        botId: ownerBotId,
        lastError: null,
        updatedAtMs: nowMs,
      })
      return { ok: true, action: 'removed', ...(board ? { board } : {}) }
    }, { token })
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

    if (op !== 'refresh') {
      if (!topicAnchor || !targetTopic) {
        return { toast: '该话题记录不存在或已清理。', toastType: 'warning' }
      }
      const done = op === 'mark_done'
      let updated: ChatTopicRecord | undefined
      try {
        updated = done
          ? await this.host.topics.markDone({ chatId, botId: ownerBot.id, topicAnchor, reason: 'board_done' })
          : await this.host.topics.reopenTopic({ chatId, topicAnchor, reason: 'board_reopen' })
      } catch (err) {
        this.host.ctx.logger?.warn?.(`[workmate][topic-board] ${op} failed: ${String(err)}`)
      }
      if (!updated || (updated.status === 'done') !== done) {
        return { toast: '保存话题状态失败，请稍后重试', toastType: 'error' }
      }
      if (done) {
        try {
          await this.host.unbindTopicSession?.(updated)
        } catch (err) {
          this.host.ctx.logger?.warn?.(`[workmate][topic-board] archive failed: ${String(err)}`)
          return { toast: '话题已完成，但会话归档失败，请重试', toastType: 'warning' }
        }
      }
      toastType = 'success'
      toastContent = done ? '已标记为已完成' : '已重新开启话题'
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
