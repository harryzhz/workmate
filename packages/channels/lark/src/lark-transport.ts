import { matchesAppsBot, appsCardReceipt, type AppsCardCheck } from './apps-card.js'
import { appsReceiptScope } from './apps-entry.js'
import { Readable } from 'node:stream'
import * as lark from '@larksuiteoapi/node-sdk'
import { publicMessageBody, stripCapabilityLinks } from './capability-links.js'
import { confirmCardPatch, recallCard, type CardPatchOptions } from './card-update.js'
import { contactRequest, createLarkHttpInstance, replyRequest, type LarkContactRequest } from './lark-contact-request.js'
import {
  createReadyCardCallbackStatus,
  createUnknownCardCallbackStatus,
  evaluateCardCallbackFromAppInfo,
  type LarkCardCallbackStatus,
} from './card-callback-guide.js'
import {
  COT_MAX_EVENTS_PER_BATCH,
  COT_REQUEST_TIMEOUT_MS,
  isCotAlreadyTerminalResponse,
  type CotEventPayload,
  type CreateCotMessageOptions,
  type CreateCotMessageResult,
} from './cot.js'
import {
  createLarkChatTab,
  deleteLarkChatTabs,
  listLarkChatTabs,
  pinLarkMessage,
  putLarkChatTopNotice,
  unpinLarkMessage,
  updateLarkChatTab,
  type CreateLarkChatTabInput,
  type LarkChatTab,
  type UpdateLarkChatTabInput,
} from './lark-chat-surface.js'
import {
  isReadableMemberName,
  listChatMembersAndBotsWithDirectory,
  listJoinedLarkChats,
  searchLarkUsersWithDirectory,
  type DirectoryCachedUserDetail as CachedUserDetail,
  type LarkDirectoryHost,
} from './lark-directory.js'
import {
  createLarkSdkLogger,
  assertLarkApiResponseOk,
  describeLarkApiError,
  isLarkApiRejection,
  isLarkRateLimitError,
  type LarkSdkErrorRecord,
} from './lark-logger.js'
import {
  extractMessageResources,
  inferLarkUploadFileType,
  normalizeBotAddedEvent,
  normalizeCardAction,
  normalizeReactionCreatedEvent,
  normalizeRecalledEvent,
  normalizeReceiveEvent,
  type CardActionEvent,
  type CardActionResult,
  type ExternalSelfMessageEvent,
  type LarkConnectionLifecycleEvent,
  type LarkEventScope,
} from './lark-transport-events.js'
import { buildLarkPostPayload } from './markdown.js'
import { historyContent } from './history-content.js'
import {
  InMemoryOutboundMessageContentStore,
  backfillInteractiveHistoryMessages,
  visibleHistoryItems,
  recordOutboundCardMessage,
  type OutboundMessageContentStore,
} from './outbound-card-content.js'
import { hasVisibleText } from './reply-text.js'
import { createGuardedLarkWsClient, forceCloseLarkWsClient } from './ws-lifecycle.js'
import type {
  BotAddedToChatEvent,
  DiscoveredLarkChat,
  InboundLarkMessage,
  LarkBotConfig,
  LarkChatMember,
  LarkDirectoryUserHit,
  LarkDownloadedResource,
  LarkHistoryMessage,
  LarkMention,
  LarkMessageDetail,
  LarkMessageReactionEvent,
  LarkMessageReactionItem,
  LarkUserSearchHit,
  RecalledLarkMessageEvent,
} from './types.js'

export type {
  CardActionEvent,
  CardActionResult,
  ExternalSelfMessageEvent,
  LarkConnectionLifecycleEvent,
} from './lark-transport-events.js'
export type {
  CreateLarkChatTabInput,
  LarkChatTab,
  UpdateLarkChatTabInput,
} from './lark-chat-surface.js'

const SEND_REPLY_RATE_LIMIT_DELAYS_MS: readonly number[] = [500, 1500]
const SEND_REPLY_RATE_LIMIT_JITTER_MS = 250

function waitForReplyRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface LarkBotProfile {
  readonly openId?: string
  readonly name?: string
  readonly avatarUrl?: string
  readonly description?: string
  readonly creatorOpenId?: string
  readonly cardCallback?: LarkCardCallbackStatus
}

export interface ListChatMembersOptions {
  readonly userAccessToken?: string
  readonly resolveUserDetails?: boolean
  readonly userDirectoryLookup?: (
    queries: readonly string[],
  ) => Promise<readonly LarkDirectoryUserHit[]>
  readonly resolveBotAvatar?: (bot: {
    readonly openId: string
    readonly name: string
    readonly larkAppId?: string
  }) => Promise<string | undefined> | string | undefined
}

export interface TransportDiagnosticsSnapshot {
  readonly ackP50Ms: number
  readonly ackP95Ms: number
  readonly ackSamples: number
  readonly sentCacheSize: number
  readonly sdkErrors: readonly LarkSdkErrorRecord[]
}

export interface LarkBotTransportOptions {
  readonly outboundMessageStore?: OutboundMessageContentStore
}

export interface LarkTransportCallbacks {
  readonly onMessage: (message: InboundLarkMessage) => Promise<void> | void
  readonly onMessageRecalled?: (event: RecalledLarkMessageEvent) => Promise<void> | void
  readonly onMessageReactionCreated?: (event: LarkMessageReactionEvent) => Promise<void> | void
  readonly onCardAction?: (
    action: CardActionEvent,
  ) => Promise<CardActionResult | void> | CardActionResult | void
  readonly onChatMembershipChange?: () => Promise<void> | void
  readonly onBotAddedToChat?: (event: BotAddedToChatEvent) => Promise<void> | void
  readonly onExternalSelfMessage?: (event: ExternalSelfMessageEvent) => void
  readonly onConnectionEvent?: (event: LarkConnectionLifecycleEvent) => void
  readonly onStatusChange?: () => void
  readonly onBotProfile?: (profile: LarkBotProfile) => void
  readonly logger?: (level: 'info' | 'warn' | 'error', message: string) => void
}

interface LarkReplyContent {
  readonly text?: string
  readonly post?: Record<string, unknown>
  readonly card?: Record<string, unknown>
}

function serializeReplyContent(payload: LarkReplyContent | undefined) {
  if (!payload) return
  const { card, post, text } = payload
  if (!card && !post && !hasVisibleText(text ?? '')) return
  return {
    msgType: card ? 'interactive' as const : 'post' as const,
    content: JSON.stringify(card ?? post ?? buildLarkPostPayload(text ?? '')),
  }
}

export interface SendLarkReplyOptions extends LarkReplyContent {
  /** Require the sending application and the platform's chat receipt for a shared Apps response. */
  readonly appsAppId?: string
  /** Each SDK call starts a new attempt. Only an explicit rejection makes it safe to resend. */
  readonly onAttemptState?: (state: 'attempted' | 'rejected') => void
  /** Cancels pending attempts, including the rate-limit wait. */
  readonly signal?: AbortSignal
  /** Opt in to cancelling in-flight HTTP with this signal and an absolute deadline. */
  readonly httpDeadlineMs?: number
  /** Recheck the destination after a confirmed rate limit. No target cancels the retry. */
  readonly resolveRetryTarget?: () => string | undefined
  /** Rebuild the payload just before each rate-limit retry. No content skips that retry. */
  readonly resolveRetryContent?: () => LarkReplyContent | undefined
  readonly chatId: string
  readonly replyToMessageId?: string
  readonly replyMode: 'new-topic' | 'reply' | 'chat'
}

export interface SendLarkProactiveOptions {
  /** Require a confirmed, deadline-bound direct card and skip chat history backfill. */
  readonly privateCard?: LarkContactRequest
  readonly receiveIdType?: 'chat_id' | 'open_id'
  readonly receiveId?: string
  readonly replyToMessageId?: string
  readonly replyInThread?: boolean
  readonly msgType: 'text' | 'post' | 'interactive' | 'image' | 'file'
  readonly content: string
}

export interface SendLarkReplyResult {
  readonly partMessageIds?: readonly string[]
  readonly larkAppId?: string
  readonly chatId?: string
  /** The previous request was explicitly rejected and the caller withdrew its retry. */
  readonly retrySkipped?: true
  readonly messageId?: string
  readonly rootId?: string
  readonly threadId?: string
}

interface CachedMemberProfile {
  readonly openId: string
  readonly name?: string
  readonly avatarUrl?: string
  readonly memberType: 'user' | 'bot'
  readonly larkAppId?: string
  readonly cachedAtMs: number
}

type PeerHistoryMessage = Pick<
  LarkHistoryMessage,
  'messageId' | 'senderOpenId' | 'senderType' | 'senderName' | 'msgType'
>

const HISTORY_PAGE_SIZE = 50
const MAX_PEER_HISTORY_PAGES = 8
const USER_DETAIL_TTL_MS = 30 * 60_000
const MAX_USER_DETAIL_CACHE = 2_000
const MEMBER_PROFILE_TTL_MS = 30 * 60_000
const MAX_MEMBER_PROFILE_CACHE = 2_000
const CONTACT_DENIED_TTL_MS = 5 * 60_000
const MAX_CONTACT_DENIED_CACHE = 2_000
const MAX_OBSERVED_BOT_CHATS = 500
const MAX_OBSERVED_BOTS_PER_CHAT = 200
const SENT_MESSAGE_TTL_MS = 10 * 60_000
const MAX_SENT_MESSAGE_CACHE = 500
const MAX_ACK_SAMPLES = 100
export const MAX_SDK_ERRORS = 100
const SPLIT_BRAIN_STARTUP_GRACE_MS = 5_000

function setBoundedCacheEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export class LarkBotTransport {
  private readonly client: lark.Client
  private readonly sdkLogger: ReturnType<typeof createLarkSdkLogger>
  private wsClient?: lark.WSClient
  private startPromise?: Promise<void>
  private lifecycleEpoch = 0
  private botOpenId?: string
  private botAvatarUrl?: string
  private botDescription?: string
  private botCreatorOpenId?: string
  private remoteBotName?: string
  private cardCallbackStatus?: LarkCardCallbackStatus
  private cardCallbackObservedLive = false
  private connected = false
  private startedAtMs?: number
  private lastEventAtMs?: number
  private lastError?: string
  private readonly userCache = new Map<string, CachedUserDetail>()
  private readonly memberProfileCache = new Map<string, CachedMemberProfile>()
  private readonly contactDeniedUntilMs = new Map<string, number>()
  private readonly observedChatBots = new Map<string, Map<string, string>>()
  private readonly sentMessageIds = new Map<string, number>()
  private readonly ackLatenciesMs: number[] = []
  private readonly sdkErrors = new Map<string, { code: string; count: number; lastAtMs: number; hint?: string }>()
  private readonly outboundMessageStore: OutboundMessageContentStore

  constructor(
    private readonly bot: LarkBotConfig,
    private readonly callbacks: LarkTransportCallbacks,
    options?: LarkBotTransportOptions,
  ) {
    this.outboundMessageStore =
      options?.outboundMessageStore ?? new InMemoryOutboundMessageContentStore()
    this.sdkLogger = createLarkSdkLogger({
      botId: bot.id,
      botName: bot.name,
      emit: (level, message) => this.log(level, message),
      onErrorCode: (code, hint) => this.recordSdkErrorCode(code, hint),
    })
    this.client = new lark.Client({
      appId: bot.larkAppId,
      appSecret: bot.larkAppSecret,
      disableTokenCache: false,
      httpInstance: createLarkHttpInstance(),
      loggerLevel: lark.LoggerLevel.warn,
      logger: this.sdkLogger,
    })
    if (bot.avatarUrl) {
      this.botAvatarUrl = bot.avatarUrl
    }
    if (bot.description) {
      this.botDescription = bot.description
    }
  }

  getDiagnosticsSnapshot(): TransportDiagnosticsSnapshot {
    const sorted = [...this.ackLatenciesMs].sort((a, b) => a - b)
    const p50 =
      sorted.length > 0
        ? Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5))] ?? 0) * 100) / 100
        : 0
    const p95 =
      sorted.length > 0
        ? Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0) * 100) / 100
        : 0
    return {
      ackP50Ms: p50,
      ackP95Ms: p95,
      ackSamples: sorted.length,
      sentCacheSize: this.sentMessageIds.size,
      sdkErrors: [...this.sdkErrors.values()].sort((a, b) => b.lastAtMs - a.lastAtMs),
    }
  }

  wasSentByThisInstance(messageId: string, now = Date.now()): boolean {
    if (!messageId) return false
    this.pruneSentMessageIds(now)
    const ts = this.sentMessageIds.get(messageId)
    return ts !== undefined && now - ts < SENT_MESSAGE_TTL_MS
  }

  private recordSentMessageId(messageId?: string, now = Date.now()): void {
    if (!messageId) return
    this.sentMessageIds.delete(messageId)
    this.sentMessageIds.set(messageId, now)
    this.pruneSentMessageIds(now)
  }

  private pruneSentMessageIds(now: number): void {
    for (const [id, ts] of this.sentMessageIds) {
      if (now - ts >= SENT_MESSAGE_TTL_MS) {
        this.sentMessageIds.delete(id)
      } else {
        break
      }
    }
    while (this.sentMessageIds.size > MAX_SENT_MESSAGE_CACHE) {
      const oldest = this.sentMessageIds.keys().next().value
      if (oldest === undefined) break
      this.sentMessageIds.delete(oldest)
    }
  }

  private recordAckLatency(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return
    this.ackLatenciesMs.push(durationMs)
    if (this.ackLatenciesMs.length > MAX_ACK_SAMPLES) {
      this.ackLatenciesMs.splice(0, this.ackLatenciesMs.length - MAX_ACK_SAMPLES)
    }
  }

  private recordSdkErrorCode(code: string, hint?: string): void {
    const prev = this.sdkErrors.get(code)
    if (prev) {
      this.sdkErrors.delete(code)
    }
    this.sdkErrors.set(code, {
      code,
      count: (prev?.count ?? 0) + 1,
      lastAtMs: Date.now(),
      ...(hint ? { hint } : prev?.hint ? { hint: prev.hint } : {}),
    })
    while (this.sdkErrors.size > MAX_SDK_ERRORS) {
      const oldest = this.sdkErrors.keys().next().value
      if (oldest === undefined) break
      this.sdkErrors.delete(oldest)
    }
  }

  getCardCallbackStatus(): LarkCardCallbackStatus | undefined {
    return this.cardCallbackStatus
  }

  setCardCallbackStatus(status: LarkCardCallbackStatus): void {
    const next =
      this.cardCallbackObservedLive && status.status !== 'ready'
        ? createReadyCardCallbackStatus(this.bot.larkAppId, status)
        : status
    const changed =
      this.cardCallbackStatus?.status !== next.status ||
      this.cardCallbackStatus?.autoSyncError !== next.autoSyncError ||
      this.cardCallbackStatus?.consoleUrl !== next.consoleUrl
    this.cardCallbackStatus = next
    if (changed) {
      this.callbacks.onStatusChange?.()
    }
  }

  get state() {
    return {
      botId: this.bot.id,
      larkAppId: this.bot.larkAppId,
      name: this.bot.name,
      ...(this.botAvatarUrl ? { avatarUrl: this.botAvatarUrl } : {}),
      ...(this.botDescription ? { description: this.botDescription } : {}),
      ...(this.botCreatorOpenId ? { creatorOpenId: this.botCreatorOpenId } : {}),
      ...(this.remoteBotName ? { remoteBotName: this.remoteBotName } : {}),
      ...(this.cardCallbackStatus ? { cardCallback: this.cardCallbackStatus } : {}),
      enabled: this.bot.enabled,
      connected: this.connected,
      botOpenId: this.botOpenId,
      startedAtMs: this.startedAtMs,
      lastEventAtMs: this.lastEventAtMs,
      lastError: this.lastError && stripCapabilityLinks(this.lastError),
    }
  }

  async start(): Promise<void> {
    if (this.wsClient) return
    if (this.startPromise) return this.startPromise

    const epoch = ++this.lifecycleEpoch
    const startTask = this.startInternal(epoch)
    this.startPromise = startTask
    try {
      await startTask
    } finally {
      if (this.startPromise === startTask) {
        this.startPromise = undefined
      }
    }
  }

  private getEventScope(): LarkEventScope {
    return {
      botId: this.bot.id,
      larkAppId: this.bot.larkAppId,
      ...(this.botOpenId ? { botOpenId: this.botOpenId } : {}),
    }
  }

  private rememberObservedChatBot(chatId: string, openId: string, label: string): void {
    let botsInChat = this.observedChatBots.get(chatId)
    if (!botsInChat) {
      botsInChat = new Map()
    }
    setBoundedCacheEntry(this.observedChatBots, chatId, botsInChat, MAX_OBSERVED_BOT_CHATS)
    if (!botsInChat.has(openId) || label !== openId) {
      setBoundedCacheEntry(botsInChat, openId, label, MAX_OBSERVED_BOTS_PER_CHAT)
    }
  }

  private handleReceiveMessageEvent(data: unknown): void {
    const t0 = performance.now()
    this.lastEventAtMs = Date.now()
    try {
      const parsed = normalizeReceiveEvent(data, this.getEventScope())
      if (!parsed) return
      if (parsed.senderType === 'bot' && parsed.senderOpenId) {
        if (this.botOpenId && parsed.senderOpenId === this.botOpenId) {
          const afterGrace =
            !this.startedAtMs ||
            parsed.createTimeMs >= this.startedAtMs + SPLIT_BRAIN_STARTUP_GRACE_MS
          if (afterGrace && !this.wasSentByThisInstance(parsed.messageId)) {
            this.callbacks.onExternalSelfMessage?.({
              botId: this.bot.id,
              larkAppId: this.bot.larkAppId,
              botOpenId: this.botOpenId,
              chatId: parsed.chatId,
              messageId: parsed.messageId,
              createTimeMs: parsed.createTimeMs,
            })
          }
        } else if (parsed.senderOpenId !== this.botOpenId) {
          const existing = this.observedChatBots.get(parsed.chatId)?.get(parsed.senderOpenId)
          if (!existing) {
            this.rememberObservedChatBot(parsed.chatId, parsed.senderOpenId, parsed.senderOpenId)
          }
        }
      }
      // Return immediately so WSClient ACKs Feishu well within the 3-second deadline
      // instead of triggering duplicate server retries during long-running agent turns.
      void Promise.resolve()
        .then(() => this.callbacks.onMessage(parsed))
        .catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err)
          this.log('error', `im.message.receive_v1 handler failed: ${this.lastError}`)
        })
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.log('error', `im.message.receive_v1 normalize failed: ${this.lastError}`)
    } finally {
      this.recordAckLatency(performance.now() - t0)
    }
  }

  private createEventDispatcher(ensureActiveOrCloseWs: () => boolean): lark.EventDispatcher {
    const onQuietEvent = (): void => {
      ensureActiveOrCloseWs()
    }
    return new lark.EventDispatcher({
      loggerLevel: lark.LoggerLevel.warn,
      logger: this.sdkLogger,
    }).register({
      'im.message.receive_v1': (data: unknown) => {
        if (!ensureActiveOrCloseWs()) return
        this.handleReceiveMessageEvent(data)
      },
      'card.action.trigger': async (data: unknown) => {
        if (!ensureActiveOrCloseWs()) return {}
        this.lastEventAtMs = Date.now()
        this.cardCallbackObservedLive = true
        if (this.cardCallbackStatus?.status !== 'ready') {
          this.setCardCallbackStatus(
            createReadyCardCallbackStatus(this.bot.larkAppId, this.cardCallbackStatus),
          )
        }
        try {
          const event = normalizeCardAction(data, this.getEventScope())
          if (!event || !this.callbacks.onCardAction) return {}
          const result = await this.callbacks.onCardAction(event)
          if (result?.toast || result?.card) {
            if (result.card && event.messageId) {
              this.recordOutboundCardContent(
                event.messageId,
                JSON.stringify(result.card),
                event.chatId,
              )
            }
            return {
              ...(result.toast
                ? { toast: { type: result.toastType ?? 'info', content: result.toast } }
                : {}),
              ...(result.card ? { card: { type: 'raw', data: result.card } } : {}),
            }
          }
          return {}
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err)
          this.log('error', `card.action.trigger handler failed: ${this.lastError}`)
          return { toast: { type: 'error', content: '操作处理失败' } }
        }
      },
      'im.message.recalled_v1': (data: unknown) => {
        if (!ensureActiveOrCloseWs()) return
        const t0 = performance.now()
        this.lastEventAtMs = Date.now()
        try {
          const parsed = normalizeRecalledEvent(data, this.getEventScope())
          if (!parsed) return
          this.invalidateCard(parsed.messageId, parsed.chatId)
          if (!this.callbacks.onMessageRecalled) return
          void Promise.resolve()
            .then(() => this.callbacks.onMessageRecalled?.(parsed))
            .catch((err) => {
              this.lastError = err instanceof Error ? err.message : String(err)
              this.log('error', `im.message.recalled_v1 handler failed: ${this.lastError}`)
            })
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err)
          this.log('error', `im.message.recalled_v1 normalize failed: ${this.lastError}`)
        } finally {
          this.recordAckLatency(performance.now() - t0)
        }
      },
      'im.message.reaction.created_v1': (data: unknown) => {
        if (!ensureActiveOrCloseWs()) return
        this.lastEventAtMs = Date.now()
        try {
          const parsed = normalizeReactionCreatedEvent(data, this.getEventScope())
          if (!parsed || !this.callbacks.onMessageReactionCreated) return
          void Promise.resolve()
            .then(() => this.callbacks.onMessageReactionCreated?.(parsed))
            .catch((err) => {
              this.log(
                'warn',
                `im.message.reaction.created_v1 handler failed: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
        } catch (err) {
          this.log(
            'warn',
            `im.message.reaction.created_v1 normalize failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      },
      'im.message.reaction.deleted_v1': onQuietEvent,
      'im.message.updated_v1': onQuietEvent,
      'im.message.message_read_v1': onQuietEvent,
      'im.chat.member.bot.added_v1': (data: unknown) => {
        if (!ensureActiveOrCloseWs()) return
        this.lastEventAtMs = Date.now()
        void Promise.resolve(this.callbacks.onChatMembershipChange?.()).catch(() => {})
        try {
          const parsed = normalizeBotAddedEvent(data, this.getEventScope())
          if (!parsed || !this.callbacks.onBotAddedToChat) return
          void Promise.resolve()
            .then(() => this.callbacks.onBotAddedToChat?.(parsed))
            .catch((err) => {
              this.lastError = err instanceof Error ? err.message : String(err)
              this.log('error', `im.chat.member.bot.added_v1 handler failed: ${this.lastError}`)
            })
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err)
          this.log('error', `im.chat.member.bot.added_v1 normalize failed: ${this.lastError}`)
        }
      },
      'im.chat.member.bot.deleted_v1': () => {
        if (!ensureActiveOrCloseWs()) return
        this.lastEventAtMs = Date.now()
        void Promise.resolve(this.callbacks.onChatMembershipChange?.()).catch(() => {})
      },
    })
  }

  private createWsClient(
    isCurrentEpoch: () => boolean,
    wsLifecycle: { state: 'pending' | 'ready' | 'reconnecting' | 'error' },
  ): lark.WSClient {
    return createGuardedLarkWsClient({
      appId: this.bot.larkAppId,
      appSecret: this.bot.larkAppSecret,
      logger: this.sdkLogger,
      isActive: isCurrentEpoch,
      onStaleClose: (phase) => {
        this.log(
          'warn',
          `Closed stale Lark WSClient (${phase}) for bot "${this.bot.name}" (${this.bot.larkAppId})`,
        )
      },
      onReady: () => {
        wsLifecycle.state = 'ready'
        const changed = !this.connected || this.lastError !== undefined
        this.connected = true
        this.lastError = undefined
        if (changed) {
          this.callbacks.onStatusChange?.()
        }
        this.callbacks.onConnectionEvent?.({ type: 'ready' })
      },
      onReconnecting: () => {
        wsLifecycle.state = 'reconnecting'
        this.connected = false
        this.lastError = '飞书长连接中断，正在自动重连…'
        this.log(
          'warn',
          `Lark WSClient reconnecting for bot "${this.bot.name}" (${this.bot.larkAppId})`,
        )
        this.callbacks.onStatusChange?.()
        this.callbacks.onConnectionEvent?.({ type: 'reconnecting' })
      },
      onReconnected: () => {
        wsLifecycle.state = 'ready'
        this.connected = true
        this.lastError = undefined
        this.log(
          'info',
          `Lark WSClient reconnected for bot "${this.bot.name}" (${this.bot.larkAppId})`,
        )
        this.callbacks.onStatusChange?.()
        this.callbacks.onConnectionEvent?.({ type: 'reconnected' })
      },
      onError: (err) => {
        wsLifecycle.state = 'error'
        const message = err instanceof Error ? err.message.trim() : String(err).trim()
        this.connected = false
        this.lastError = message ? stripCapabilityLinks(message) : '飞书长连接异常终止'
        this.log(
          'error',
          `Lark WSClient error for bot "${this.bot.name}" (${this.bot.larkAppId}): ${this.lastError}`,
        )
        this.callbacks.onStatusChange?.()
        this.callbacks.onConnectionEvent?.({ type: 'error', error: this.lastError })
      },
    })
  }

  private async startInternal(epoch: number): Promise<void> {
    this.startedAtMs = Date.now()
    this.lastError = undefined

    try {
      await this.fetchBotProfile()
    } catch (err) {
      this.log(
        'warn',
        `fetch bot info failed for ${this.bot.name}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    if (epoch !== this.lifecycleEpoch) return

    let wsRef: lark.WSClient | undefined
    const isCurrentEpoch = (): boolean =>
      epoch === this.lifecycleEpoch && (!wsRef || this.wsClient === wsRef)
    const ensureActiveOrCloseWs = (): boolean => {
      if (isCurrentEpoch()) return true
      if (wsRef) forceCloseLarkWsClient(wsRef)
      return false
    }

    const dispatcher = this.createEventDispatcher(ensureActiveOrCloseWs)
    const wsLifecycle: { state: 'pending' | 'ready' | 'reconnecting' | 'error' } = {
      state: 'pending',
    }
    const ws = this.createWsClient(isCurrentEpoch, wsLifecycle)
    wsRef = ws
    if (epoch !== this.lifecycleEpoch) {
      forceCloseLarkWsClient(ws)
      return
    }
    this.wsClient = ws

    try {
      await ws.start({ eventDispatcher: dispatcher })
    } catch (err) {
      if (this.wsClient === ws) {
        this.wsClient = undefined
        this.connected = false
      }
      forceCloseLarkWsClient(ws)
      throw err
    }

    if (!isCurrentEpoch()) {
      forceCloseLarkWsClient(ws)
      return
    }

    if (wsLifecycle.state !== 'reconnecting' && wsLifecycle.state !== 'error') {
      this.connected = true
      this.callbacks.onStatusChange?.()
      this.log('info', `Lark WSClient connected for bot "${this.bot.name}" (${this.bot.larkAppId})`)
    }
  }

  async stop(): Promise<void> {
    this.lifecycleEpoch += 1
    this.startPromise = undefined
    const ws = this.wsClient
    this.wsClient = undefined
    this.connected = false
    if (ws) {
      forceCloseLarkWsClient(ws)
    }
    this.callbacks.onStatusChange?.()
  }

  /**
   * Stops inbound WebSocket event delivery while keeping the REST client and
   * cached bot identity intact so in-flight turns can finish replying during drain.
   */
  async pauseInbound(): Promise<void> {
    await this.stop()
  }

  /** Zero-network-cost lookup of a cached Feishu user or bot display name. */
  getCachedUserName(openId: string | undefined, now = Date.now()): string | undefined {
    const key = openId?.trim()
    if (!key) return undefined
    const cached = this.userCache.get(key)
    if (cached && now - cached.cachedAtMs < USER_DETAIL_TTL_MS && isReadableMemberName(cached.name, key)) {
      return cached.name.trim()
    }
    const member = this.memberProfileCache.get(key)
    if (
      member &&
      now - member.cachedAtMs < MEMBER_PROFILE_TTL_MS &&
      isReadableMemberName(member.name, key)
    ) {
      return member.name!.trim()
    }
    return undefined
  }

  /** Zero-network-cost lookup of cached Feishu user/bot profile metadata (name, unionId, avatar). */
  getCachedUserProfile(
    openId: string | undefined,
    now = Date.now(),
  ): { readonly openId: string; readonly unionId?: string; readonly name?: string; readonly avatarUrl?: string } | undefined {
    const key = openId?.trim()
    if (!key) return undefined
    const rawUser = this.userCache.get(key)
    const user = rawUser && now - rawUser.cachedAtMs < USER_DETAIL_TTL_MS ? rawUser : undefined
    const rawMember = this.memberProfileCache.get(key)
    const member =
      rawMember && now - rawMember.cachedAtMs < MEMBER_PROFILE_TTL_MS ? rawMember : undefined
    if (!user && !member) return undefined
    const userName = isReadableMemberName(user?.name, key) ? user!.name.trim() : undefined
    const memberName = isReadableMemberName(member?.name, key) ? member!.name!.trim() : undefined
    const cleanName = userName || memberName
    const unionId = user?.unionId?.trim() || undefined
    const avatarUrl = user?.avatarUrl?.trim() || member?.avatarUrl?.trim() || undefined
    return {
      openId: key,
      ...(unionId ? { unionId } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    }
  }

  private rememberChatMembers(
    chatId: string,
    members: readonly LarkChatMember[],
    now = Date.now(),
  ): void {
    for (const m of members) {
      const openId = m.openId?.trim()
      if (!openId) continue
      const readableName = isReadableMemberName(m.name, openId) ? m.name.trim() : undefined
      const avatarUrl = m.avatarUrl?.trim() || undefined
      const prev = this.memberProfileCache.get(openId)
      if (readableName || avatarUrl) {
        setBoundedCacheEntry(
          this.memberProfileCache,
          openId,
          {
            openId,
            ...(readableName
              ? { name: readableName }
              : prev?.name
                ? { name: prev.name }
                : {}),
            ...(avatarUrl
              ? { avatarUrl }
              : prev?.avatarUrl
                ? { avatarUrl: prev.avatarUrl }
                : {}),
            memberType: m.memberType,
            ...(m.larkAppId
              ? { larkAppId: m.larkAppId }
              : prev?.larkAppId
                ? { larkAppId: prev.larkAppId }
                : {}),
            cachedAtMs: now,
          },
          MAX_MEMBER_PROFILE_CACHE,
        )
      }
      if (m.memberType === 'bot' && readableName) {
        this.rememberObservedChatBot(chatId, openId, readableName)
      }
    }
  }

  async fetchBotProfile(): Promise<LarkBotProfile> {
    const res = (await this.client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info/',
    })) as {
      bot?: { open_id?: string; app_name?: string; avatar_url?: string }
      data?: { bot?: { open_id?: string; app_name?: string; avatar_url?: string } }
    }
    const info = res?.bot ?? res?.data?.bot
    const openId = info?.open_id?.trim() || undefined
    let name = info?.app_name?.trim() || undefined
    let avatarUrl = info?.avatar_url?.trim() || undefined
    let description: string | undefined
    let creatorOpenId: string | undefined
    let cardCallback: LarkCardCallbackStatus | undefined

    try {
      const appRes = (await this.client.request({
        method: 'GET',
        url: `/open-apis/application/v6/applications/${encodeURIComponent(this.bot.larkAppId)}`,
        params: { lang: 'zh_cn', user_id_type: 'open_id' },
      })) as {
        app?: {
          app_name?: string
          avatar_url?: string
          description?: string
          creator_id?: string
          create_source?: string
          callback_info?: {
            callback_type?: string
            request_url?: string
            subscribed_callbacks?: string[]
          }
          owner?: { type?: number; owner_id?: string }
          i18n?: Array<{ i18n_key?: string; name?: string; description?: string }>
        }
        data?: {
          app?: {
            app_name?: string
            avatar_url?: string
            description?: string
            creator_id?: string
            create_source?: string
            callback_info?: {
              callback_type?: string
              request_url?: string
              subscribed_callbacks?: string[]
            }
            owner?: { type?: number; owner_id?: string }
            i18n?: Array<{ i18n_key?: string; name?: string; description?: string }>
          }
        }
      }
      const app = appRes?.data?.app ?? appRes?.app
      if (app) {
        const i18nList = Array.isArray(app.i18n) ? app.i18n : []
        const zhEntry = i18nList.find((item) => item?.i18n_key === 'zh_cn')
        const descCandidate =
          zhEntry?.description?.trim() ??
          i18nList.find((item) => item?.description?.trim())?.description?.trim() ??
          app.description?.trim()
        if (descCandidate) {
          description = descCandidate
        }
        if (!avatarUrl && app.avatar_url?.trim()) {
          avatarUrl = app.avatar_url.trim()
        }
        if (!name) {
          name = zhEntry?.name?.trim() || app.app_name?.trim() || undefined
        }
        const rawCreatorId = app.creator_id?.trim()
        const rawOwnerId =
          app.owner?.type === 2 ? app.owner.owner_id?.trim() : undefined
        const candidateCreator = rawCreatorId || rawOwnerId
        if (candidateCreator && candidateCreator.startsWith('ou_')) {
          creatorOpenId = candidateCreator
        }
        const evaluated = evaluateCardCallbackFromAppInfo({
          larkAppId: this.bot.larkAppId,
          ...(app.callback_info ? { callbackInfo: app.callback_info } : {}),
          ...(app.create_source ? { createSource: app.create_source } : {}),
        })
        cardCallback =
          this.cardCallbackObservedLive && evaluated.status !== 'ready'
            ? createReadyCardCallbackStatus(this.bot.larkAppId, evaluated)
            : evaluated.status === 'missing' && this.cardCallbackStatus?.autoSyncAttempted
              ? {
                  ...evaluated,
                  autoSyncAttempted: true,
                  ...(this.cardCallbackStatus.autoSyncError
                    ? { autoSyncError: this.cardCallbackStatus.autoSyncError }
                    : {}),
                  ...(this.cardCallbackStatus.consoleUrl
                    ? { consoleUrl: this.cardCallbackStatus.consoleUrl }
                    : {}),
                }
              : evaluated
      }
    } catch {
      // Optional scope (application:application:self_manage); degrade gracefully.
      if (!this.cardCallbackStatus) {
        cardCallback = createUnknownCardCallbackStatus(this.bot.larkAppId)
      }
    }

    if (openId) this.botOpenId = openId
    if (name) this.remoteBotName = name
    if (avatarUrl) this.botAvatarUrl = avatarUrl
    if (description) this.botDescription = description
    if (creatorOpenId) this.botCreatorOpenId = creatorOpenId
    if (cardCallback) this.cardCallbackStatus = cardCallback
    const profile: LarkBotProfile = {
      ...(openId ? { openId } : {}),
      ...(name ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(description ? { description } : {}),
      ...(creatorOpenId ? { creatorOpenId } : {}),
      ...(cardCallback ? { cardCallback } : {}),
    }
    if (openId || avatarUrl || name || description || creatorOpenId || cardCallback) {
      this.callbacks.onBotProfile?.(profile)
    }
    return profile
  }

  async resolveOpenIdByEmail(email: string): Promise<string | undefined> {
    const cleanEmail = email.trim()
    if (!cleanEmail || !cleanEmail.includes('@')) return undefined
    try {
      const res = (await this.client.request({
        method: 'POST',
        url: '/open-apis/contact/v3/users/batch_get_id',
        params: { user_id_type: 'open_id' },
        data: { emails: [cleanEmail], include_resigned: false },
      })) as { data?: { user_list?: Array<{ user_id?: string; email?: string }> } }
      for (const item of res?.data?.user_list ?? []) {
        const candidate = item.user_id?.trim()
        if (candidate && candidate.startsWith('ou_')) {
          return candidate
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    try {
      const res = await this.client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      })
      return (res as { data?: { reaction_id?: string } })?.data?.reaction_id
    } catch (err) {
      this.log('warn', `addReaction(${emojiType}) failed: ${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
  }

  async removeReaction(
    messageId: string,
    reactionId: string,
    options?: { readonly requireSuccess?: boolean },
  ): Promise<void> {
    try {
      const res = await this.client.im.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      })
      assertLarkApiResponseOk(res, 'removeReaction')
      if (options?.requireSuccess && res?.code !== 0) throw new Error('Unconfirmed reaction deletion')
    } catch (err) {
      // Temporary feedback is best-effort. A status replacement must not stack on a failed delete.
      if (options?.requireSuccess) {
        // A previous timed-out delete may have succeeded. Only a complete read
        // under the same identity can confirm that the exact ID has gone.
        if (await this.confirmReactionAbsent(messageId, reactionId)) return
        throw err
      }
      this.log('warn', `removeReaction failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async confirmReactionAbsent(messageId: string, reactionId: string): Promise<boolean> {
    let pageToken: string | undefined
    for (let page = 0; page < 10; page++) {
      const res = await this.client.im.messageReaction.list({
        path: { message_id: messageId },
        params: { page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
      })
      const data = res?.data
      if (res?.code !== 0 || !Array.isArray(data?.items)) return false
      if (data.items.some(item => !item.reaction_id || item.reaction_id === reactionId)) return false
      if (data.has_more === false) return true
      if (data.has_more !== true || !data.page_token || data.page_token === pageToken) return false
      pageToken = data.page_token
    }
    return false
  }

  async listMessageReactions(messageId: string): Promise<LarkMessageReactionItem[]> {
    const cleanId = messageId.trim()
    if (!cleanId) return []
    try {
      const res = await this.client.im.messageReaction.list({
        path: { message_id: cleanId },
        params: {
          user_id_type: 'open_id',
          page_size: 50,
        },
      })
      const items = (
        res as {
          data?: {
            items?: Array<{
              reaction_id?: string
              reaction_type?: { emoji_type?: string }
              operator?: { operator_id?: string; operator_type?: string }
            }>
          }
        }
      )?.data?.items
      if (!Array.isArray(items)) return []
      return items.map((item) => {
        const rawType = item.operator?.operator_type
        const operatorType: 'user' | 'app' | 'unknown' =
          rawType === 'user' ? 'user' : rawType === 'app' ? 'app' : 'unknown'
        return {
          ...(item.reaction_id ? { reactionId: item.reaction_id } : {}),
          ...(item.reaction_type?.emoji_type ? { emojiType: item.reaction_type.emoji_type } : {}),
          ...(item.operator?.operator_id ? { operatorId: item.operator.operator_id.trim() } : {}),
          operatorType,
        }
      })
    } catch {
      return []
    }
  }

  async downloadResourceBuffer(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    options: { readonly maxBytes?: number; readonly timeoutMs?: number } = {},
  ): Promise<Buffer | undefined> {
    const maxBytes =
      typeof options.maxBytes === 'number' && options.maxBytes > 0
        ? options.maxBytes
        : 25 * 1024 * 1024
    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : 30_000
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const res = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      })
      const stream = (
        res as {
          getReadableStream?: () => NodeJS.ReadableStream & { destroy?: (err?: Error) => void }
        }
      )?.getReadableStream?.()
      if (!stream) return undefined
      const destroyStream = (reason: Error) => {
        try {
          stream.destroy?.(reason)
        } catch {
          // Best-effort stream teardown.
        }
      }
      let timedOut = false
      timeoutTimer = setTimeout(() => {
        timedOut = true
        destroyStream(new Error(`download timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timeoutTimer.unref?.()

      const chunks: Buffer[] = []
      let totalBytes = 0
      for await (const chunk of stream) {
        if (timedOut) {
          throw new Error(`download timed out after ${timeoutMs}ms`)
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.length
        if (totalBytes > maxBytes) {
          const err = new Error(
            `resource size exceeded limit (${totalBytes} > ${maxBytes} bytes)`,
          )
          destroyStream(err)
          throw err
        }
        chunks.push(buf)
      }
      return Buffer.concat(chunks, totalBytes)
    } catch (err) {
      this.log(
        'warn',
        `downloadResource(${type}:${fileKey}) failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      return undefined
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
    }
  }

  async downloadImageAsBase64(messageId: string, imageKey: string): Promise<string | undefined> {
    const buf = await this.downloadResourceBuffer(messageId, imageKey, 'image')
    return buf?.toString('base64')
  }

  async uploadImageBuffer(buffer: Buffer): Promise<string> {
    const res = await this.client.im.image.create({
      data: {
        image_type: 'message',
        image: Readable.from([buffer]) as unknown as Buffer,
      },
    })
    const key = (res as { image_key?: string; data?: { image_key?: string } })?.image_key ??
      (res as { data?: { image_key?: string } })?.data?.image_key
    if (!key) throw new Error('Failed to upload image to Lark (missing image_key)')
    return key
  }

  async uploadFileBuffer(
    buffer: Buffer,
    fileName: string,
  ): Promise<{ fileKey: string; fileName: string }> {
    const safeName = fileName.trim() || 'attachment.bin'
    const res = await this.client.im.file.create({
      data: {
        file_type: inferLarkUploadFileType(safeName),
        file_name: safeName,
        file: Readable.from([buffer]) as unknown as Buffer,
      },
    })
    const key = (res as { file_key?: string; data?: { file_key?: string } })?.file_key ??
      (res as { data?: { file_key?: string } })?.data?.file_key
    if (!key) throw new Error('Failed to upload file to Lark (missing file_key)')
    return { fileKey: key, fileName: safeName }
  }

  async sendProactiveMessage(options: SendLarkProactiveOptions): Promise<SendLarkReplyResult> {
    const { privateCard, receiveId } = options
    if (privateCard) {
      if (options.receiveIdType !== 'open_id' || !options.receiveId?.trim() || options.replyToMessageId ||
          options.msgType !== 'interactive') throw Error('私密卡片只能直接发送给本人')
      privateCard.signal.throwIfAborted()
    }
    if (options.replyToMessageId) {
      const res = await this.client.im.message.reply({
        path: { message_id: options.replyToMessageId },
        data: {
          msg_type: options.msgType,
          content: options.content,
          reply_in_thread: Boolean(options.replyInThread),
        },
      })
      assertLarkApiResponseOk(res, 'im.message.reply')
      const data = (res as { data?: { message_id?: string; root_id?: string; thread_id?: string } })?.data
      this.recordSentMessageId(data?.message_id)
      if (options.msgType === 'interactive') {
        this.recordOutboundCardContent(
          data?.message_id,
          options.content,
          res.data?.chat_id || (options.receiveIdType === 'chat_id' ? options.receiveId : undefined),
        )
      }
      return {
        messageId: data?.message_id,
        rootId: data?.root_id,
        threadId: data?.thread_id,
      }
    }
    if (!receiveId) {
      throw new Error('receiveId or replyToMessageId is required')
    }
    const create = () => this.client.im.message.create({
      params: { receive_id_type: options.receiveIdType ?? 'chat_id' },
      data: {
        receive_id: receiveId,
        msg_type: options.msgType,
        content: options.content,
      },
    })
    const res = await (privateCard ? replyRequest.run({ ...privateCard, sensitive: true }, create) : create())
    if (privateCard) {
      const data = res?.data
      const id = data?.message_id
      if (res?.code !== 0 || !data || typeof id !== 'string' || !id || id.trim() !== id ||
          ('msg_type' in data && data.msg_type !== 'interactive') || ('deleted' in data && data.deleted !== false)) {
        throw Error('私密卡片发送回执未确认')
      }
    }
    assertLarkApiResponseOk(res, 'im.message.create')
    const data = (res as { data?: { message_id?: string; root_id?: string; thread_id?: string } })?.data
    this.recordSentMessageId(data?.message_id)
    if (!privateCard && options.msgType === 'interactive') {
      this.recordOutboundCardContent(
        data?.message_id,
        options.content,
        res.data?.chat_id || ((options.receiveIdType ?? 'chat_id') === 'chat_id' ? options.receiveId : undefined),
      )
    }
    return {
      messageId: data?.message_id,
      rootId: data?.root_id,
      threadId: data?.thread_id,
    }
  }

  async sendReply(options: SendLarkReplyOptions): Promise<SendLarkReplyResult> {
    if (options.appsAppId !== undefined && (!options.appsAppId || options.appsAppId !== this.bot.larkAppId)) {
      throw Error('Apps 发送应用不匹配')
    }
    const initial = serializeReplyContent(options)
    if (!initial) {
      this.log(
        'warn',
        `Refused to send blank reply to chat ${options.chatId} (replyTo=${options.replyToMessageId ?? '-'})`,
      )
      return {}
    }

    const performSend = async (attempt: number): Promise<SendLarkReplyResult> => {
      let replyToMessageId = options.replyToMessageId
      if (attempt > 0 && options.resolveRetryTarget) {
        replyToMessageId = options.resolveRetryTarget()
        if (!replyToMessageId) throw new DOMException('Reply target cancelled', 'AbortError')
      }
      const payload = attempt > 0 && options.resolveRetryContent
        ? serializeReplyContent(options.resolveRetryContent()) : initial
      if (!payload) return { retrySkipped: true }
      const { msgType, content } = payload
      let res
      options.onAttemptState?.('attempted')
      try {
        res = replyToMessageId && options.replyMode !== 'chat'
          ? await this.client.im.message.reply({
              path: { message_id: replyToMessageId },
              data: { msg_type: msgType, content, reply_in_thread: options.replyMode === 'new-topic' },
            })
          : await this.client.im.message.create({
              params: { receive_id_type: 'chat_id' },
              data: { receive_id: options.chatId, msg_type: msgType, content },
            })
        assertLarkApiResponseOk(res, 'sendReply')
        if (options.appsAppId && res?.code !== 0) throw Error('Apps 发送回执未确认')
      } catch (err) {
        if (options.onAttemptState && ((typeof res?.code === 'number' && res.code !== 0) || isLarkApiRejection(err))) {
          options.onAttemptState('rejected')
        }
        throw err
      }
      const data = (
        res as { data?: { message_id?: string; root_id?: string; thread_id?: string } }
      )?.data
      const scope = options.appsAppId ? appsReceiptScope(res?.data, this.bot.larkAppId, options.chatId,
        options.replyMode === 'chat' ? undefined : replyToMessageId) : undefined
      this.recordSentMessageId(data?.message_id)
      if (msgType === 'interactive') {
        this.recordOutboundCardContent(data?.message_id, content, options.chatId)
      }
      return {
        ...scope,
        messageId: data?.message_id,
        rootId: data?.root_id,
        threadId: data?.thread_id,
      }
    }

    const send = () => this.runWithRateLimitRetry(performSend, options.chatId, options.signal)
    if (options.httpDeadlineMs === undefined) return send()
    if (!options.signal || !Number.isFinite(options.httpDeadlineMs) || options.httpDeadlineMs <= Date.now()) {
      throw Error('Invalid or expired reply deadline')
    }
    return replyRequest.run({ signal: options.signal, deadlineMs: options.httpDeadlineMs }, send)
  }

  private async runWithRateLimitRetry<T>(
    operation: (attempt: number) => Promise<T>,
    chatId: string,
    signal?: AbortSignal,
  ): Promise<T> {
    let attempt = 0
    while (true) {
      signal?.throwIfAborted()
      try {
        return await operation(attempt)
      } catch (err) {
        if (!isLarkRateLimitError(err) || attempt >= SEND_REPLY_RATE_LIMIT_DELAYS_MS.length) {
          throw err
        }
        const baseDelay = SEND_REPLY_RATE_LIMIT_DELAYS_MS[attempt]!
        const jitter = Math.floor(Math.random() * SEND_REPLY_RATE_LIMIT_JITTER_MS)
        const delayMs = baseDelay + jitter
        const detail = describeLarkApiError(err)
        attempt += 1
        this.log(
          'warn',
          `sendReply rate-limited (chat=${chatId}, code=${detail.code ?? '429'}, attempt=${attempt}/${SEND_REPLY_RATE_LIMIT_DELAYS_MS.length}), retrying in ${delayMs}ms`,
        )
        await waitForReplyRetry(delayMs, signal)
      }
    }
  }

  private invalidateCard(id: string, chat: string, source?: 'confirmed-delete') {
    // A cache failure cannot invalidate a verified DELETE or prevent external recall dispatch.
    try { recallCard(this.outboundMessageStore, id, this.bot.id, chat, source) }
    catch { this.log('error', '撤回卡片的缓存标记写入失败') }
  }

  async appsCardReceipt(query: AppsCardCheck) {
    const result = await appsCardReceipt(this.client, this.bot, this.botOpenId, query, this.outboundMessageStore)
    if (result && query.action === 'retire') {
      this.invalidateCard(result.messageId!, result.chatId!, 'confirmed-delete')
    } else if (result && 'card' in query) {
      this.recordOutboundCardContent(result.messageId, JSON.stringify(query.card), result.chatId)
    }
    return result
  }

  async patchMessageCard(
    messageId: string,
    card: Record<string, unknown>,
    options: CardPatchOptions = {},
  ): Promise<void> {
    try {
      const receipt = options.appsReceipt
      if (receipt && (receipt.messageId !== messageId || !matchesAppsBot(receipt, this.bot))) {
        throw Error('预览卡原受众不匹配')
      }
      const rawContent = JSON.stringify(card)
      await confirmCardPatch(this.outboundMessageStore, messageId, options,
        () => this.client.im.message.patch({ path: { message_id: messageId }, data: { content: rawContent } }),
        () => {
          if (!options.privateCard) this.recordOutboundCardContent(messageId, rawContent, receipt?.chatId)
        },
      )
    } catch (err) {
      if (options.throwOnError || options.privateCard) throw err
      this.log(
        'warn',
        `patchMessageCard(${messageId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async pinMessage(messageId: string): Promise<void> {
    await pinLarkMessage(this.client, assertLarkApiResponseOk, messageId)
  }

  async unpinMessage(messageId: string): Promise<void> {
    await unpinLarkMessage(this.client, assertLarkApiResponseOk, messageId)
  }

  async putChatTopNotice(chatId: string, messageId: string): Promise<void> {
    await putLarkChatTopNotice(this.client, assertLarkApiResponseOk, chatId, messageId)
  }

  async listChatTabs(chatId: string): Promise<LarkChatTab[]> {
    return listLarkChatTabs(this.client, assertLarkApiResponseOk, chatId)
  }

  async createChatTab(
    chatId: string,
    input: CreateLarkChatTabInput,
  ): Promise<LarkChatTab | undefined> {
    return createLarkChatTab(this.client, assertLarkApiResponseOk, chatId, input)
  }

  async updateChatTab(
    chatId: string,
    input: UpdateLarkChatTabInput,
  ): Promise<LarkChatTab | undefined> {
    return updateLarkChatTab(this.client, assertLarkApiResponseOk, chatId, input)
  }

  async deleteChatTabs(chatId: string, tabIds: readonly string[]): Promise<void> {
    await deleteLarkChatTabs(this.client, assertLarkApiResponseOk, chatId, tabIds)
  }

  private async requestWithTimeout<T>(
    run: () => Promise<T>,
    timeoutMs = COT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Lark CoT request timed out after ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async createCotMessage(options: CreateCotMessageOptions): Promise<CreateCotMessageResult> {
    const data: Record<string, unknown> = {
      receive_id: options.chatId,
    }
    if (options.originMessageId && options.originMessageId.startsWith('om_')) {
      data.origin_message_id = options.originMessageId
      if (options.replyInThread) {
        data.reply_in_thread = true
      }
    }
    const res = (await this.requestWithTimeout(() =>
      this.client.request({
        method: 'POST',
        url: '/open-apis/im/v1/message_cot',
        params: { receive_id_type: 'chat_id' },
        data,
      }),
    )) as {
      code?: number
      msg?: string
      data?: { cot_id?: string; message_id?: string }
    }
    if (typeof res?.code === 'number' && res.code !== 0) {
      throw new Error(`createCotMessage rejected (${res.code}): ${res.msg || 'unknown error'}`)
    }
    const cotId = res?.data?.cot_id?.trim()
    const messageId = res?.data?.message_id?.trim()
    if (!cotId || !messageId) {
      throw new Error('createCotMessage returned empty cot_id or message_id')
    }
    this.recordSentMessageId(messageId)
    return { cotId, messageId }
  }

  async appendCotEvents(
    cotId: string,
    messageId: string,
    events: readonly CotEventPayload[],
  ): Promise<{ readonly alreadyTerminal: boolean }> {
    if (events.length === 0) return { alreadyTerminal: false }
    for (let i = 0; i < events.length; i += COT_MAX_EVENTS_PER_BATCH) {
      const slice = events.slice(i, i + COT_MAX_EVENTS_PER_BATCH)
      const res = (await this.requestWithTimeout(() =>
        this.client.request({
          method: 'PUT',
          url: '/open-apis/im/v1/message_cot',
          data: {
            cot_id: cotId,
            message_id: messageId,
            events: slice,
          },
        }),
      )) as { code?: number; msg?: string }
      if (isCotAlreadyTerminalResponse(res)) {
        return { alreadyTerminal: true }
      }
      if (typeof res?.code === 'number' && res.code !== 0) {
        throw new Error(`appendCotEvents rejected (${res.code}): ${res.msg || 'unknown error'}`)
      }
    }
    return { alreadyTerminal: false }
  }

  async completeCotMessage(
    cotId: string,
    messageId: string,
    reason: 'done' | 'error',
  ): Promise<{ readonly alreadyTerminal: boolean }> {
    const res = (await this.requestWithTimeout(() =>
      this.client.request({
        method: 'POST',
        url: `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(cotId)}`,
        params: { message_id: messageId, reason },
      }),
    )) as { code?: number; msg?: string }
    if (isCotAlreadyTerminalResponse(res)) {
      return { alreadyTerminal: true }
    }
    if (typeof res?.code === 'number' && res.code !== 0) {
      throw new Error(`completeCotMessage rejected (${res.code}): ${res.msg || 'unknown error'}`)
    }
    return { alreadyTerminal: false }
  }

  private getDirectoryHost(): LarkDirectoryHost {
    return {
      client: this.client,
      botId: this.bot.id,
      botName: this.bot.name,
      larkAppId: this.bot.larkAppId,
      getBotOpenId: () => this.botOpenId,
      ensureBotOpenId: async () => {
        await this.fetchBotProfile()
      },
      getFreshCachedUser: (openId) => {
        const cached = this.userCache.get(openId)
        return cached && Date.now() - cached.cachedAtMs < USER_DETAIL_TTL_MS ? cached : undefined
      },
      cacheUserDetail: (detail) => {
        setBoundedCacheEntry(this.userCache, detail.openId, detail, MAX_USER_DETAIL_CACHE)
      },
      lookupUserDetail: (openId, fallbackName) => this.lookupUserDetail(openId, fallbackName),
      getObservedChatBots: (chatId) => this.observedChatBots.get(chatId),
      rememberChatMembers: (chatId, members) => this.rememberChatMembers(chatId, members),
      log: (level, message) => this.log(level, message),
    }
  }

  async listJoinedChats(isCurrent?: () => boolean): Promise<DiscoveredLarkChat[]> {
    const epoch = this.lifecycleEpoch
    return listJoinedLarkChats(
      this.getDirectoryHost(),
      () => epoch === this.lifecycleEpoch && (isCurrent?.() ?? true),
    )
  }

  /**
   * Lists both human members and bots/agents in a group chat (excluding this bot itself).
   */
  async listChatMembersAndBots(
    chatId: string,
    options: ListChatMembersOptions = {},
  ): Promise<LarkChatMember[]> {
    return listChatMembersAndBotsWithDirectory(this.getDirectoryHost(), chatId, options)
  }

  /**
   * Searches users across enterprise directory, direct OpenID/email lookup, and joined group members.
   */
  async searchUsers(
    query: string,
    userAccessToken?: string,
    userDirectoryLookup?: (queries: readonly string[]) => Promise<readonly LarkDirectoryUserHit[]>,
  ): Promise<LarkUserSearchHit[]> {
    return searchLarkUsersWithDirectory(
      this.getDirectoryHost(),
      query,
      userAccessToken,
      userDirectoryLookup,
    )
  }

  async resolveUserSummary(
    openId: string,
    fallbackName?: string,
  ): Promise<
    { openId: string; unionId?: string; name: string; email?: string; avatarUrl?: string } | undefined
  > {
    if (!openId.trim()) return undefined
    const detail = await this.lookupUserDetail(openId.trim(), fallbackName)
    if (!detail) return undefined
    return {
      openId: detail.openId,
      ...(detail.unionId ? { unionId: detail.unionId } : {}),
      name: detail.name,
      ...(detail.email ? { email: detail.email } : {}),
      ...(detail.avatarUrl ? { avatarUrl: detail.avatarUrl } : {}),
    }
  }

  private async resolveHistoryScope(
    options: { readonly chatId: string; readonly threadId?: string },
    mode: 'general' | 'collab',
  ) {
    let containerIdType: 'chat' | 'thread' = 'chat'
    let containerId = options.chatId
    let filterRootMessageId: string | undefined

    if (options.threadId) {
      const target = options.threadId.trim()
      if (target.startsWith('omt_')) {
        containerIdType = 'thread'
        containerId = target
      } else if (target.startsWith('om_')) {
        // Resolve omt_ thread id from root message if possible; otherwise filter chat history by root_id.
        try {
          const rootRes = await this.client.im.message.get({ path: { message_id: target } })
          const rootItem = rootRes.data?.items?.[0] as { thread_id?: string } | undefined
          if (mode === 'collab') {
            assertLarkApiResponseOk(rootRes, 'peer history root')
            if (!rootItem) throw new Error('Missing peer history root')
          }
          if (rootItem?.thread_id) {
            containerIdType = 'thread'
            containerId = rootItem.thread_id
          } else {
            filterRootMessageId = target
          }
        } catch (error) {
          // General history permits a best-effort chat fallback, hop counting needs a known scope.
          if (mode === 'collab') throw error
          filterRootMessageId = target
        }
      }
    }

    return { containerIdType, containerId, filterRootMessageId }
  }

  private fetchHistoryPage(
    scope: { containerIdType: 'chat' | 'thread'; containerId: string },
    pageSize: number,
    pageToken?: string,
  ) {
    return this.client.im.message.list({
      params: {
        container_id_type: scope.containerIdType,
        container_id: scope.containerId,
        sort_type: 'ByCreateTimeDesc',
        page_size: pageSize,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    })
  }

  /** Newest page first. Only an explicit boundary proves that no older speaker is missing. */
  async *listPeerCollabHistoryPages(options: {
    readonly chatId: string
    readonly threadId: string
    readonly signal: AbortSignal
  }) {
    options.signal.throwIfAborted()
    const scope = await this.resolveHistoryScope(options, 'collab')
    if (scope.containerIdType !== 'thread' && !scope.filterRootMessageId) return
    const seenTokens = new Set<string>()
    let pageToken: string | undefined
    for (let page = 0; page < MAX_PEER_HISTORY_PAGES; page++) {
      options.signal.throwIfAborted()
      const res = await this.fetchHistoryPage(scope, HISTORY_PAGE_SIZE, pageToken)
      options.signal.throwIfAborted()
      assertLarkApiResponseOk(res, 'peer history')
      if (!Array.isArray(res.data?.items) || !res.data.items.length) return

      const messages: PeerHistoryMessage[] = []
      let atStart = false
      for (const item of res.data.items) {
        if (item.deleted) continue
        const messageId = item.message_id?.trim()
        if (!messageId) return
        const root = scope.filterRootMessageId
        if (root && messageId !== root && item.root_id !== root) continue
        const senderOpenId = item.sender?.id?.trim()
        const kind = item.sender?.sender_type
        if (!senderOpenId || !item.msg_type) return
        if (kind !== 'user' && kind !== 'bot' && kind !== 'app') return
        const senderType = kind === 'user' ? 'user' : 'bot'
        messages.push({
          messageId,
          senderOpenId,
          senderType,
          msgType: item.msg_type,
          ...(senderType === 'user' ? { senderName: this.getCachedUserName(senderOpenId) } : {}),
        })
        if (senderType === 'user' || messageId === root) {
          atStart = true
          break
        }
      }
      const complete = atStart || (!scope.filterRootMessageId && res.data.has_more === false)
      yield { messages: messages.reverse(), complete }
      if (complete || res.data.has_more !== true) return
      pageToken = res.data.page_token?.trim()
      if (!pageToken || seenTokens.has(pageToken)) return
      seenTokens.add(pageToken)
    }
  }

  async listMessages(options: {
    readonly chatId: string
    readonly threadId?: string
    readonly limit?: number
  }): Promise<LarkHistoryMessage[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 30, 100))
    const scope = await this.resolveHistoryScope(options, 'general')
    const { filterRootMessageId } = scope
    const maxPages = filterRootMessageId ? 4 : Math.ceil(limit / HISTORY_PAGE_SIZE)
    const mapped: LarkHistoryMessage[] = []
    let pageToken: string | undefined

    for (let page = 0; page < maxPages && mapped.length < limit; page += 1) {
      const remaining = limit - mapped.length
      const pageSize = filterRootMessageId
        ? HISTORY_PAGE_SIZE
        : Math.min(HISTORY_PAGE_SIZE, remaining)
      const res = await this.fetchHistoryPage(scope, pageSize, pageToken)

      const rawItems = visibleHistoryItems(res.data?.items ?? [], this.outboundMessageStore)
      for (const item of rawItems) {
        const messageId = typeof item.message_id === 'string' ? item.message_id : ''
        if (!messageId) continue
        const rootId = typeof item.root_id === 'string' && item.root_id ? item.root_id : undefined
        if (filterRootMessageId && messageId !== filterRootMessageId && rootId !== filterRootMessageId) {
          continue
        }
        mapped.push(await this.formatApiMessageItem(item))
        if (mapped.length >= limit) break
      }

      const hasMore = Boolean(res.data?.has_more)
      const nextToken = typeof res.data?.page_token === 'string' ? res.data.page_token.trim() : ''
      if (!hasMore || !nextToken) break
      pageToken = nextToken
    }

    return this.backfillInteractiveMessages(mapped.reverse(), options.chatId)
  }

  isMessageRecalled(messageId: string): boolean {
    return this.outboundMessageStore.isRecalled(messageId)
  }

  hasRecalledMessage(messageIds: readonly string[]): boolean {
    return this.outboundMessageStore.recalledIds(messageIds).size > 0
  }

  async getMessageDetail(
    messageId: string,
    options: {
      readonly downloadResources?: boolean
      readonly includeRaw?: boolean
      /** A quote must retain all forwarded sources or be omitted entirely. */
      readonly forQuote?: boolean
    } = {},
  ): Promise<LarkMessageDetail | undefined> {
    const res = await this.client.im.message.get({ path: { message_id: messageId } })
    const items = (res.data?.items ?? []) as Array<Record<string, unknown>>
    if (items.length === 0) return undefined

    const primary = items[0]!
    if (Boolean(primary.deleted) || primary.message_id !== messageId || this.isMessageRecalled(messageId)) {
      return undefined
    }
    const rawBase = await this.formatApiMessageItem(primary, options.includeRaw)
    const rawSubs: LarkHistoryMessage[] = []
    if (rawBase.msgType === 'merge_forward' && items.length > 1) {
      const visible = visibleHistoryItems(items.slice(1), this.outboundMessageStore)
      if (options.forQuote && visible.length !== items.length - 1) return undefined
      for (const sub of visible) {
        rawSubs.push(await this.formatApiMessageItem(sub))
      }
    }
    const [resolvedBase, ...backfilledSubs] = this.backfillInteractiveMessages([rawBase, ...rawSubs], rawBase.chatId)
    if (!resolvedBase || resolvedBase.messageId !== messageId) return undefined
    if (options.forQuote && backfilledSubs.length !== rawSubs.length) return undefined
    const text =
      resolvedBase.msgType === 'merge_forward' && backfilledSubs.length > 0
        ? backfilledSubs
            .map(
              (subFmt) =>
                `[${subFmt.senderName || subFmt.senderOpenId || subFmt.senderType}] ${subFmt.text}`,
            )
            .join('\n')
        : resolvedBase.text

    let downloaded: LarkDownloadedResource[] | undefined

    if (options.downloadResources && resolvedBase.resources.length > 0) {
      downloaded = []
      for (const r of resolvedBase.resources.slice(0, 10)) {
        if (this.isMessageRecalled(messageId)) return undefined
        const buf = await this.downloadResourceBuffer(messageId, r.key, r.type)
        if (buf) {
          downloaded.push({
            type: r.type,
            key: r.key,
            fileName: r.name || (r.type === 'image' ? `${r.key}.png` : r.key),
            dataBase64: buf.toString('base64'),
          })
        }
      }
    }

    const forwardedMessageIds = backfilledSubs.map(item => item.messageId)
    if (this.hasRecalledMessage([messageId, ...forwardedMessageIds])) return undefined
    return {
      ...resolvedBase,
      text,
      ...(options.forQuote && forwardedMessageIds.length ? { forwardedMessageIds } : {}),
      ...(downloaded && downloaded.length > 0 ? { downloaded } : {}),
    }
  }

  private recordOutboundCardContent(
    messageId: string | undefined,
    rawCardContent: string,
    chatId?: string,
  ): void {
    recordOutboundCardMessage(this.outboundMessageStore, {
      ...(messageId ? { messageId } : {}),
      botId: this.bot.id,
      ...(chatId ? { chatId } : {}),
      rawCardContent,
      onWarn: (msg) => this.log('warn', msg),
    })
  }

  private backfillInteractiveMessages(messages: LarkHistoryMessage[], chatId?: string): LarkHistoryMessage[] {
    const recalled = this.outboundMessageStore.recalledIds(messages.map(item => item.messageId))
    const visible = messages.filter(item => !recalled.has(item.messageId))
    return backfillInteractiveHistoryMessages(visible, this.outboundMessageStore, chatId, (msg) =>
      this.log('warn', msg),
    )
  }

  private async formatApiMessageItem(item: Record<string, unknown>, includeRaw = false): Promise<LarkMessageDetail> {
    const messageId = typeof item.message_id === 'string' ? item.message_id : ''
    const chatId = typeof item.chat_id === 'string' && item.chat_id ? item.chat_id : undefined
    const rootId = typeof item.root_id === 'string' && item.root_id ? item.root_id : undefined
    const parentId = typeof item.parent_id === 'string' && item.parent_id ? item.parent_id : undefined
    const threadId = typeof item.thread_id === 'string' && item.thread_id ? item.thread_id : undefined
    const msgType = typeof item.msg_type === 'string' ? item.msg_type : 'text'
    const body = (item.body ?? {}) as Record<string, unknown>
    const content = typeof body.content === 'string' ? body.content : ''
    const sender = (item.sender ?? {}) as Record<string, unknown>
    const senderId = typeof sender.id === 'string' && sender.id ? sender.id : undefined
    const senderTypeRaw = typeof sender.sender_type === 'string' ? sender.sender_type : 'user'
    const senderType: 'user' | 'bot' = senderTypeRaw === 'app' || senderTypeRaw === 'bot' ? 'bot' : 'user'
    const mentionsRaw = Array.isArray(item.mentions) ? item.mentions : []
    const mentions: LarkMention[] = mentionsRaw.map((m) => {
      const rec = (m ?? {}) as Record<string, unknown>
      return {
        key: typeof rec.key === 'string' ? rec.key : '',
        ...(typeof rec.id === 'string' ? { openId: rec.id } : {}),
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      }
    })

    const { rawContent, text: display } = historyContent(msgType, content, senderType)
    let text = display
    for (const m of mentions) {
      if (m.key && m.name) {
        text = text.split(m.key).join(`@${m.name}`)
      }
    }

    let senderName: string | undefined
    if (senderId) {
      if (senderId === this.botOpenId) {
        senderName = this.bot.name
      } else if (senderType === 'user') {
        const detail = await this.lookupUserDetail(senderId)
        senderName = detail?.name
      } else {
        for (const botsInChat of this.observedChatBots.values()) {
          if (botsInChat.has(senderId)) {
            senderName = botsInChat.get(senderId)
            break
          }
        }
      }
    }

    const createTimeMs = Number(item.create_time)
    const resources = extractMessageResources(msgType, rawContent)

    return {
      messageId,
      ...(chatId ? { chatId } : {}),
      ...(rootId ? { rootId } : {}),
      ...(parentId ? { parentId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(senderId ? { senderOpenId: senderId } : {}),
      ...(senderName ? { senderName } : {}),
      senderType,
      msgType,
      ...(includeRaw ? { rawContent: publicMessageBody(rawContent) } : {}),
      text: stripCapabilityLinks(text) || (resources.length > 0 ? `[${msgType}]` : ''),
      createTimeMs: Number.isFinite(createTimeMs) && createTimeMs > 0 ? createTimeMs : 0,
      resources,
    }
  }

  /** Display lookups may use names and enriched avatars, never as evidence for a tool grant. */
  private async lookupUserDetail(openId: string, fallbackName?: string): Promise<CachedUserDetail | undefined> {
    const cached = this.userCache.get(openId)
    if (cached && Date.now() - cached.cachedAtMs < USER_DETAIL_TTL_MS) return cached
    try {
      const detail = await this.fetchContactUser(openId, fallbackName)
      setBoundedCacheEntry(this.userCache, openId, detail, MAX_USER_DETAIL_CACHE)
      return detail
    } catch {
      // The contact scope may exclude a colleague. Keep display fallback out of the cache.
      return fallbackName ? { openId, name: fallbackName, cachedAtMs: Date.now() } : undefined
    }
  }

  /** Bypass display caches. Only a successful, matching SDK response can attest a missing union ID. */
  async verifyUserIdentity(
    openId: string,
    expectedAppId: string,
    request: LarkContactRequest,
  ): Promise<{ openId: string; unionId?: string }> {
    if (!expectedAppId || this.bot.larkAppId !== expectedAppId) throw new Error('通讯录应用不匹配')
    request.signal.throwIfAborted()
    const user = await contactRequest.run(request, () => this.fetchContactUser(openId))
    return { openId: user.openId, ...(user.unionId ? { unionId: user.unionId } : {}) }
  }

  private checkContactBackoff(openId: string): void {
    const until = this.contactDeniedUntilMs.get(openId)
    if (!until) return
    if (Date.now() < until) throw new Error('通讯录查询处于退避期')
    this.contactDeniedUntilMs.delete(openId)
  }

  private async fetchContactUser(openId: string, fallbackName?: string): Promise<CachedUserDetail> {
    if (!openId.trim()) throw new Error('缺少通讯录用户标识')
    this.checkContactBackoff(openId)
    const request = contactRequest.getStore()
    try {
      const res = await this.client.contact.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      })
      request?.signal.throwIfAborted()
      // A concurrent failure while awaiting the SDK invalidates this in-flight result.
      this.checkContactBackoff(openId)
      if (res?.code !== 0) throw new Error('通讯录查询未成功')
      const user = res.data?.user
      if (!user?.open_id || user.open_id !== openId) throw new Error('通讯录未返回匹配的用户')
      const unionId = user.union_id
      if (unionId !== undefined && (typeof unionId !== 'string' || !unionId.trim() ||
          unionId.trim() !== unionId || unionId.startsWith('open:'))) {
        throw new Error('通讯录返回的统一成员标识无效')
      }
      const avatarUrl = user.avatar?.avatar_72 || user.avatar?.avatar_240 || user.avatar?.avatar_origin
      return {
        openId: user.open_id,
        ...(unionId ? { unionId } : {}),
        name: user.name || fallbackName || openId,
        ...(user.en_name ? { enName: user.en_name } : {}),
        ...(user.email || user.enterprise_email ? { email: user.enterprise_email || user.email } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        cachedAtMs: Date.now(),
      }
    } catch (error) {
      // A cancelled lookup says nothing about the directory or concurrent lookups.
      if (request && (request.signal.aborted || Date.now() >= request.deadlineMs)) throw error
      if (!this.contactDeniedUntilMs.has(openId)) {
        setBoundedCacheEntry(this.contactDeniedUntilMs, openId, Date.now() + CONTACT_DENIED_TTL_MS, MAX_CONTACT_DENIED_CACHE)
      }
      throw error
    }
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    this.callbacks.logger?.(level, stripCapabilityLinks(message))
  }
}
