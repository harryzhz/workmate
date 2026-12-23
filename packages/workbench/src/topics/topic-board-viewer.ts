import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  buildFeishuThreadAppLink,
  isGroupEnabled,
  redactSecretsAndPii,
  resolveEffectiveGuestReadOnly,
  resolveEffectiveTopicBoardEnabled,
  resolveEffectiveTopicChatTabEnabled,
  type LarkBotConfig,
  type LarkGroupConfig,
  type TopicStatus,
} from '@workmate/channel-lark'
import {
  matchesAnyAllowedAuthority,
  sendPlainText,
  singleHeader,
} from '../http-navigation-guard.js'
import { isLoopbackOrigin } from '../session-handoff.js'
import {
  parseViewerTicketV2ExpiryMs,
  signScopedViewerTicketV2,
  verifyScopedViewerTicketV2,
  type LarkSessionViewerService,
  type ViewerTicketSignOptions,
} from '../session-viewer.js'
import type { LarkBridgeStore } from '../store.js'
import {
  renderChatBoardErrorHtml,
  renderChatBoardHtml,
  type PublicTopicBoardItem,
  type PublicTopicBoardPayload,
} from './topic-board-html.js'

export const WORKMATE_CHAT_BOARD_PATH = '/workmate/chat-board'
export const WORKMATE_PUBLIC_CHAT_BOARD_API_PATH = '/api/workmate/public/chat-board'
export const BOARD_TICKET_DOMAIN = 'lark-topic-board:v1:'
const HEADER_BOARD_TICKET = 'x-workmate-board-ticket'
const MAX_PUBLIC_BOARD_LIMIT = 100
const DEFAULT_PUBLIC_BOARD_LIMIT = 50
const COLUMN_SIZE = 12
const STATUSES = ['active', 'waiting', 'done'] as const
type Pages = Partial<Record<TopicStatus, number>>
const BOARD_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self' https://*.feishu.cn https://*.larksuite.com https://*.larkoffice.com"

export interface TopicBoardViewerRequestOptions {
  readonly liveOrigin: string
  readonly advertisedOrigin: string
}

function boardText(value: string): string {
  return redactSecretsAndPii(value)
    .replace(/(?:https?:\/\/|file:\/\/|\/(?:Users|home)\/)\S+/gi, '[链接已隐藏]')
    .replace(/(?:ticket|launchToken|session)\s*[=:]\s*\S+|\bsession-[\da-f-]{16,}/gi, '[已隐藏]')
    .replace(/(?:cli|om|ou|on|oc|omt)_[a-zA-Z0-9_-]+/g, '[标识已隐藏]')
}

function sendBoardJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

function sendBoardHtml(res: ServerResponse, method: string, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': BOARD_PAGE_CSP,
  })
  res.end(method === 'HEAD' ? undefined : html)
}

function parseStatusParam(raw: string | null): TopicStatus | undefined {
  const clean = raw?.trim().toLowerCase()
  if (clean === 'active' || clean === 'waiting' || clean === 'done') return clean
  return undefined
}

/**
 * Independent, Fail-Closed read-only group task board viewer (`/workmate/chat-board`
 * and `/api/workmate/public/chat-board`). Signs chat-scoped HMAC-SHA256 tickets under
 * an isolated domain (`lark-topic-board:v1:`), verifies with `timingSafeEqual`, rejects
 * loopback origins when building external URLs, and never reads or exposes `launchToken`.
 */
export class TopicBoardViewerService {
  constructor(
    private readonly store: LarkBridgeStore,
    private readonly getSessionViewer?: () => LarkSessionViewerService | undefined,
  ) {}

  signTicket(chatId: string, options?: ViewerTicketSignOptions): string {
    const clean = chatId.trim()
    const secret = this.store.getViewerTicketSecret()
    return signScopedViewerTicketV2(secret, BOARD_TICKET_DOMAIN, clean, options)
  }

  parseTicketExpiryMs(ticket: string): number | undefined {
    return parseViewerTicketV2ExpiryMs(ticket)
  }

  verifyTicket(chatId: string, ticket: string, nowMs = Date.now()): boolean {
    const cleanChat = chatId.trim()
    const cleanTicket = ticket.trim()
    if (!cleanChat || !cleanTicket || cleanChat.length > 128 || /[\r\n]/.test(cleanChat)) {
      return false
    }
    const secret = this.store.getViewerTicketSecret()
    return verifyScopedViewerTicketV2(secret, BOARD_TICKET_DOMAIN, cleanChat, cleanTicket, nowMs)
  }

  /**
   * Builds a non-loopback read-only board URL for Feishu cards and Chat Tabs.
   * Returns `undefined` for loopback or empty origins so `localhost` / `127.0.0.1`
   * links are never leaked to group chats.
   */
  buildBoardUrl(
    baseOrigin: string,
    chatId: string,
    options?: ViewerTicketSignOptions,
  ): string | undefined {
    const cleanOrigin = baseOrigin.trim().replace(/\/+$/, '')
    const cleanChat = chatId.trim()
    const base = URL.parse(cleanOrigin)
    if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
        base.pathname !== '/' || base.search || base.hash || !cleanChat || isLoopbackOrigin(cleanOrigin)) {
      return undefined
    }
    const ticket = this.signTicket(cleanChat, options)
    return `${base.origin}${WORKMATE_CHAT_BOARD_PATH}?chat=${encodeURIComponent(cleanChat)}&ticket=${encodeURIComponent(ticket)}`
  }

  private resolveChatBoardContext(chatId: string): {
    readonly accessible: boolean
    readonly ownerBot?: LarkBotConfig
    readonly ownerGroup?: LarkGroupConfig
    readonly chatName: string
  } {
    const bots = this.store.listBots().filter((b) => b.enabled)
    let accessible = false
    let ownerBot: LarkBotConfig | undefined
    let ownerGroup: LarkGroupConfig | undefined
    let chatName = ''

    const boardRow = this.store.topicBoardRepo.getBoard(chatId)
    const prioritizedBots = boardRow
      ? [
          ...bots.filter((b) => b.id === boardRow.botId),
          ...bots.filter((b) => b.id !== boardRow.botId),
        ]
      : bots

    for (const bot of prioritizedBots) {
      const group =
        typeof this.store.getEffectiveGroup === 'function'
          ? this.store.getEffectiveGroup(bot.id, chatId)
          : this.store.getGroup(bot.id, chatId)
      if (!isGroupEnabled(bot, group)) continue
      if (this.store.hasSyncedChatsForBot(bot.id) && !this.store.isBotInChat(bot.id, chatId)) continue
      if (!chatName && group?.chatName?.trim()) {
        chatName = group.chatName.trim()
      }
      const boardOn = resolveEffectiveTopicBoardEnabled(bot, group)
      const tabOn = resolveEffectiveTopicChatTabEnabled(bot, group)
      if (boardOn || tabOn) {
        accessible = true
        if (!ownerBot) {
          ownerBot = bot
          ownerGroup = group
        }
      }
    }

    if (!chatName) {
      const targetBotId = ownerBot?.id ?? prioritizedBots[0]?.id ?? ''
      const resolved = targetBotId
        ? this.store.targetResolver?.resolveChatTarget?.(targetBotId, chatId, {
            chatType: 'group',
          })
        : undefined
      if (resolved?.chatName?.trim()) {
        chatName = resolved.chatName.trim()
      }
    }
    return {
      accessible,
      ...(ownerBot ? { ownerBot } : {}),
      ...(ownerGroup ? { ownerGroup } : {}),
      chatName: boardText(chatName || '群聊任务看板'),
    }
  }

  isChatBoardAccessible(chatId: string): boolean {
    return this.resolveChatBoardContext(chatId).accessible
  }

  buildPublicPayload(
    chatId: string,
    origin: string,
    filters: { readonly status?: TopicStatus; readonly query?: string; readonly limit?: number; readonly pages?: Pages } = {},
  ): PublicTopicBoardPayload {
    const ctx = this.resolveChatBoardContext(chatId)
    const repo = this.store.topicRepo
    const query = filters.query?.trim().slice(0, 120)
    const columns = !filters.status && (filters.pages !== undefined || filters.limit === undefined)
    const counts = repo.countTopics({ chatId, query, searchOwner: columns })
    const totalMatched = filters.status ? counts[filters.status] : counts.active + counts.waiting + counts.done
    const pages: Pages = {}
    const topics = columns ? STATUSES.flatMap((status) => {
      const requested = filters.pages?.[status] ?? 1
      const last = Math.max(1, Math.ceil(counts[status] / COLUMN_SIZE))
      const page = Number.isSafeInteger(requested) ? Math.max(1, Math.min(last, requested)) : 1
      pages[status] = page
      return counts[status] ? repo.listTopicsByChat(chatId, {
        status, query, searchOwner: true, limit: COLUMN_SIZE, offset: (page - 1) * COLUMN_SIZE,
      }) : []
    }) : repo.listTopicsByChat(chatId, {
      status: filters.status, query,
      limit: Math.max(1, Math.min(MAX_PUBLIC_BOARD_LIMIT, Math.floor(filters.limit ?? DEFAULT_PUBLIC_BOARD_LIMIT))),
    })

    const cleanOrigin = origin.trim().replace(/\/+$/, '')
    const sessionViewer = this.getSessionViewer?.()
    const allowGuestSessionLinks =
      Boolean(ctx.ownerBot) &&
      Boolean(cleanOrigin) &&
      !isLoopbackOrigin(cleanOrigin) &&
      resolveEffectiveGuestReadOnly(ctx.ownerBot!, ctx.ownerGroup)

    const links = allowGuestSessionLinks && sessionViewer
      ? sessionViewer.boardSessionLinks(cleanOrigin, chatId, topics.flatMap((t) => t.latestSessionId ? [t.latestSessionId] : []))
      : undefined
    const owners = new Map(this.store.listBots().map((bot) => [bot.id, bot.name]))
    const items: PublicTopicBoardItem[] = topics.map((topic) => {
      const botName = owners.get(topic.ownerBotId)
      const threadUrl = buildFeishuThreadAppLink(chatId, topic.threadId)
      const sessionUrl = topic.latestSessionId && links?.get(topic.latestSessionId)
      const actorRaw = topic.lastActorName || botName || topic.creatorName || ''
      const summaryRaw = !columns && topic.summaryText ? boardText(topic.summaryText) : undefined
      return {
        topicAnchor: topic.topicAnchor,
        title: boardText(topic.title || '未命名话题'),
        status: topic.status,
        ...(botName ? { ownerName: boardText(botName) } : {}),
        ...(!columns && actorRaw ? { actorName: boardText(actorRaw) } : {}),
        turnCount: topic.turnCount,
        updatedAtMs: topic.updatedAtMs,
        createdAtMs: topic.createdAtMs,
        ...(topic.closedAtMs !== undefined ? { closedAtMs: topic.closedAtMs } : {}),
        ...(summaryRaw ? { summaryText: summaryRaw } : {}),
        ...(threadUrl ? { threadUrl } : {}),
        ...(sessionUrl ? { sessionUrl } : {}),
      }
    })

    const boardRow = this.store.topicBoardRepo.getBoard(chatId)
    return {
      ok: true,
      chatId,
      chatName: ctx.chatName,
      counts,
      totalMatched,
      ...(columns ? { pages, pageSize: COLUMN_SIZE } : {}),
      items,
      ...(boardRow?.lastSyncedAtMs !== undefined ? { lastSyncedAtMs: boardRow.lastSyncedAtMs } : {}),
    }
  }

  private validateIncomingRequest(
    req: IncomingMessage,
    options: TopicBoardViewerRequestOptions,
  ):
    | { readonly ok: true; readonly parsedUrl: URL; readonly chatId: string; readonly ticket: string }
    | { readonly ok: false; readonly status: number; readonly error: string } {
    const allowedOrigins = [options.liveOrigin, options.advertisedOrigin].filter(Boolean)
    const hostHeader = singleHeader(req.headers.host)
    if (allowedOrigins.length > 0 && !matchesAnyAllowedAuthority(hostHeader, allowedOrigins)) {
      return { ok: false, status: 403, error: 'forbidden_host' }
    }

    const base = options.advertisedOrigin || options.liveOrigin || 'http://127.0.0.1'
    let parsedUrl: URL
    try {
      parsedUrl = new URL(req.url ?? '/', base)
    } catch {
      return { ok: false, status: 400, error: 'invalid_url' }
    }

    const chatId = parsedUrl.searchParams.get('chat')?.trim() ?? ''
    const ticket =
      parsedUrl.searchParams.get('ticket')?.trim() ||
      singleHeader(req.headers[HEADER_BOARD_TICKET]) ||
      ''
    if (!this.verifyTicket(chatId, ticket)) {
      return { ok: false, status: 403, error: 'invalid_board_ticket' }
    }
    if (!this.isChatBoardAccessible(chatId)) {
      return { ok: false, status: 403, error: 'topic_board_disabled' }
    }
    return { ok: true, parsedUrl, chatId, ticket }
  }

  handleBoardPageRequest(
    req: IncomingMessage,
    res: ServerResponse,
    options: TopicBoardViewerRequestOptions,
  ): void {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendPlainText(res, 405, 'method not allowed\n', { allow: 'GET, HEAD' })
      return
    }
    const auth = this.validateIncomingRequest(req, options)
    if (!auth.ok) {
      const msg =
        auth.error === 'topic_board_disabled'
          ? '该群未开启任务看板或顶栏标签页功能。'
          : '该看板链接已失效、签名密钥已重置，或无权访问该群看板。'
      sendBoardHtml(res, method, auth.status, renderChatBoardErrorHtml('无法打开任务看板', msg))
      return
    }

    const payload = this.buildPublicPayload(auth.chatId, options.advertisedOrigin || options.liveOrigin, { pages: {} })
    const html = renderChatBoardHtml({
      initialPayload: payload,
      apiPath: WORKMATE_PUBLIC_CHAT_BOARD_API_PATH,
      ticket: auth.ticket,
    })
    sendBoardHtml(res, method, 200, html)
  }

  handlePublicBoardApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    options: TopicBoardViewerRequestOptions,
  ): void {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendBoardJson(res, 405, { ok: false, error: 'method_not_allowed' })
      return
    }
    const auth = this.validateIncomingRequest(req, options)
    if (!auth.ok) {
      sendBoardJson(res, auth.status, { ok: false, error: auth.error })
      return
    }

    const status = parseStatusParam(auth.parsedUrl.searchParams.get('status'))
    const query = auth.parsedUrl.searchParams.get('q')?.trim() || undefined
    const params = auth.parsedUrl.searchParams
    const pages = !status && params.get('view') === 'columns'
      ? Object.fromEntries(STATUSES.map((s) => [s, Number(params.get(s + 'Page'))]))
      : undefined
    const rawLimit = params.get('limit')
    const parsedLimit = rawLimit ? Number(rawLimit) : undefined
    const payload = this.buildPublicPayload(
      auth.chatId,
      options.advertisedOrigin || options.liveOrigin,
      {
        pages,
        ...(status ? { status } : {}),
        ...(query ? { query } : {}),
        limit: parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : DEFAULT_PUBLIC_BOARD_LIMIT,
      },
    )
    sendBoardJson(res, 200, payload)
  }
}
