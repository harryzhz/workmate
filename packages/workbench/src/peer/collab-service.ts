import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GROUP_COLLAB_CONFIG,
  countPriorPeerCollabHops,
  findLastHumanSenderInHistory,
  formatFeishuHandoffMessageText,
  resolvePeerCollabThreadAnchor,
  type CollabPeerEntry,
  type CollabPeerRosterEntry,
  type CollabPeerRosterSnapshot,
  type GroupCollabCandidate,
  type GroupCollabConfig,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type PeerArtifactRef,
} from '@workmate/channel-lark'
import type { AgentToolFacade } from '../agent-tool-facade.js'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import type { LarkBridgeStore } from '../store.js'
import type { CrossHostBackoffCoordinator } from './backoff-coordinator.js'
import {
  MAX_PEER_ARTIFACTS,
  PeerCollabError,
  findLocalBotByPeer,
  normalizePeerArtifacts,
  resolveTargetCollabPeer,
  withTimeout,
} from './helpers.js'
import type { LocalPeerBus } from './local-bus.js'
import type {
  ActivePeerAskSummary,
  MultiMentionArbitrationResult,
  PeerCollabInboundSnapshot,
  PeerCollabPipelineBridge,
  PeerHandoffDispatchInput,
  PeerStopRequestInput,
  PeerStopResult,
  PeerStopScope,
  PendingPeerHandoff,
  PendingPeerHandoffFile,
} from './types.js'

export { PeerCollabError }

const THREAD_HISTORY_FETCH_TIMEOUT_MS = 1_500
const PROFILE_FETCH_TIMEOUT_MS = 2_000
const MAX_HANDOFF_SUMMARY_CHARS = 2_000
const MAX_HANDOFF_FILES = 5

export interface ResolvedCollabPeer {
  readonly openId: string
  readonly name: string
  readonly larkAppId?: string
  readonly roleSummary: string
  readonly allowHandoff: boolean
  readonly allowAsk: boolean
  readonly isLocal: boolean
  readonly localBotId?: string
  readonly connected: boolean
  readonly mode: 'local' | 'feishu'
}

export interface ListGroupPeersResult {
  readonly botId: string
  readonly chatId: string
  readonly enabled: boolean
  readonly maxHops: number
  readonly coordinatorOpenId?: string
  readonly multiMentionWaitSec: number
  readonly peers: readonly ResolvedCollabPeer[]
}

export interface StageOrDispatchHandoffInput {
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly to: string
  readonly summary: string
  readonly artifacts?: readonly unknown[]
  readonly files?: readonly PendingPeerHandoffFile[]
  readonly immediate?: boolean
  readonly enforceCliScope?: boolean
}

export interface StageOrDispatchHandoffResult {
  readonly staged: boolean
  readonly dispatched: boolean
  readonly mode: 'local' | 'feishu'
  readonly botId: string
  readonly chatId: string
  readonly target: {
    readonly openId: string
    readonly name: string
    readonly localBotId?: string
  }
  readonly messageIds?: readonly string[]
  readonly message: string
}

export type LocalPeerHandoffHandler = (
  input: PeerHandoffDispatchInput,
) => Promise<{ readonly delivered: boolean; readonly messageId?: string }>

export interface PeerCollabServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly getFacade: () => AgentToolFacade
  readonly getInbound: () => InboundPipeline
}

function summarizeBotRole(bot: LarkBotConfig): string {
  const roleName = bot.role?.enabled ? bot.role.name.trim() : ''
  if (roleName) return roleName.slice(0, 80)
  const desc = bot.description.trim().replace(/\s+/g, ' ')
  if (desc) return desc.slice(0, 80)
  return ''
}

function normalizeFiles(
  raw: readonly PendingPeerHandoffFile[] | undefined,
): PendingPeerHandoffFile[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  if (raw.length > MAX_HANDOFF_FILES) {
    throw new PeerCollabError(
      'too_many_files',
      `单次交棒最多附带 ${MAX_HANDOFF_FILES} 个文件`,
      400,
    )
  }
  return raw
    .filter((f) => f && typeof f.fileName === 'string' && typeof f.dataBase64 === 'string')
    .map((f) => ({
      fileName: f.fileName.trim() || 'attachment',
      dataBase64: f.dataBase64,
    }))
}

export type CrossHostMultiMentionHandler = (input: {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly group: LarkGroupConfig
  readonly signal?: AbortSignal
}) => Promise<MultiMentionArbitrationResult>

export class PeerCollabService implements PeerCollabPipelineBridge {
  private localHandoffHandler?: LocalPeerHandoffHandler
  private localBus?: LocalPeerBus
  private crossHostMultiMentionHandler?: CrossHostMultiMentionHandler
  private crossHostBotMessageObserver?: (msg: InboundLarkMessage) => void

  constructor(private readonly host: PeerCollabServiceHost) {}

  setLocalHandoffHandler(handler: LocalPeerHandoffHandler | undefined): void {
    this.localHandoffHandler = handler
  }

  attachLocalBus(bus: LocalPeerBus | undefined): void {
    this.localBus = bus
    this.localHandoffHandler = bus ? (input) => bus.dispatchLocalHandoff(input) : undefined
  }

  attachBackoffCoordinator(coordinator: CrossHostBackoffCoordinator | undefined): void {
    this.crossHostMultiMentionHandler = coordinator
      ? (input) => coordinator.arbitrateCrossHostMultiMention(input)
      : undefined
    this.crossHostBotMessageObserver = coordinator
      ? (msg) => coordinator.observeBotMessage(msg)
      : undefined
  }

  setCrossHostMultiMentionHandler(handler: CrossHostMultiMentionHandler | undefined): void {
    this.crossHostMultiMentionHandler = handler
  }

  observeInboundBotMessage(msg: InboundLarkMessage): void {
    this.crossHostBotMessageObserver?.(msg)
  }

  async arbitrateMultiMention(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
    signal?: AbortSignal,
  ): Promise<MultiMentionArbitrationResult> {
    if (!group.collab?.enabled) return { action: 'proceed' }
    if (this.localBus) {
      const localDecision = this.localBus.arbitrateSameHostMultiMention(bot, msg, group)
      if (localDecision.action !== 'proceed') {
        return localDecision
      }
    }
    if (this.crossHostMultiMentionHandler) {
      return await this.crossHostMultiMentionHandler({ bot, transport, msg, group, signal })
    }
    return { action: 'proceed' }
  }

  cancelSessionLocalAsks(sessionId: string): number {
    return this.localBus?.cancelSessionAsks(sessionId) ?? 0
  }

  async cancelThreadCollabCascade(input: {
    readonly excludeBotId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly senderOpenId?: string
  }): Promise<number> {
    const anchor = input.rootId || input.threadId
    let total = this.localBus?.cancelThreadAsks(input.chatId, anchor) ?? 0
    const inbound = this.host.getInbound()
    if (typeof inbound.cancelThreadForBot === 'function') {
      for (const otherBot of this.host.store.listBots()) {
        if (otherBot.id === input.excludeBotId) continue
        const otherGroup = this.host.store.getGroup(otherBot.id, input.chatId)
        if (!otherGroup?.collab?.enabled) continue
        const cancelled = await inbound.cancelThreadForBot({
          botId: otherBot.id,
          chatId: input.chatId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.rootId ? { rootId: input.rootId } : {}),
          ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
        })
        total += cancelled
      }
    }
    return total
  }

  listActivePeers(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly chatId?: string
    readonly enforceCliScope?: boolean
  }): {
    readonly botId: string
    readonly chatId: string
    readonly enabled: boolean
    readonly activeAsks: readonly ActivePeerAskSummary[]
    readonly activeTurns: readonly {
      readonly turnId: string
      readonly botId: string
      readonly botName: string
      readonly routeKey: string
      readonly trigger: string
      readonly elapsedMs: number
      readonly sessionId?: string
    }[]
  } {
    const listed = this.listGroupPeers(input)
    const nowMs = Date.now()
    const inbound = this.host.getInbound()
    const allowedLocalBotIds = new Set<string>([listed.botId])
    const botNameById = new Map<string, string>()
    const selfBot = this.host.store.getBot(listed.botId)
    if (selfBot) botNameById.set(selfBot.id, selfBot.name)
    for (const p of listed.peers) {
      if (p.localBotId) {
        allowedLocalBotIds.add(p.localBotId)
        botNameById.set(p.localBotId, p.name)
      }
    }

    const activeAsks = this.localBus?.listActiveAsks({ chatId: listed.chatId, nowMs }) ?? []
    const activeTurns = (inbound.listActiveTurnSummaries?.(nowMs) ?? [])
      .filter((t) => t.chatId === listed.chatId && allowedLocalBotIds.has(t.botId))
      .map((t) => ({
        turnId: t.id,
        botId: t.botId,
        botName: botNameById.get(t.botId) ?? this.host.store.getBot(t.botId)?.name ?? t.botId,
        routeKey: t.routeKey,
        trigger: t.trigger,
        elapsedMs: Math.max(0, nowMs - t.startedAtMs),
        ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      }))

    return {
      botId: listed.botId,
      chatId: listed.chatId,
      enabled: listed.enabled,
      activeAsks,
      activeTurns,
    }
  }

  /**
   * Precisely stops a single collaborating peer agent (or a single in-flight
   * `peer ask` delegation by `askId`) without interrupting the caller or other
   * parallel peers in the same chat/thread.
   */
  async stopSinglePeer(input: PeerStopRequestInput): Promise<PeerStopResult> {
    const scopeInfo = this.resolveScopedTarget({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.enforceCliScope ? { enforceCliScope: true } : {}),
    })
    const listed = this.listGroupPeers({
      botId: scopeInfo.botId,
      chatId: scopeInfo.chatId,
    })
    if (!listed.enabled) {
      throw new PeerCollabError(
        'collab_disabled',
        '当前群聊未开启多智能体协作（可在群配置「实验性 → 多智能体协作」中启用）',
        403,
      )
    }

    const rawTo = input.to?.trim() || ''
    const inferredAskId =
      input.askId?.trim() || (/^ask_[a-z0-9-]+$/i.test(rawTo) ? rawTo : '')
    const targetQuery = inferredAskId && !input.askId?.trim() ? '' : rawTo
    if (!inferredAskId && !targetQuery) {
      throw new PeerCollabError(
        'missing_target',
        '请指定要精准停止的单个伙伴名称/botId/openId（--to）或后台问询 ID（--ask-id）',
        400,
      )
    }

    const effectiveScope: PeerStopScope =
      input.scope ?? (inferredAskId && !targetQuery ? 'ask' : 'all')
    const threadAnchor = input.rootId || input.threadId || scopeInfo.threadId || scopeInfo.replyToMessageId
    const selfBot = this.host.store.getBot(scopeInfo.botId)
    const selfOpenId =
      this.host.connections.getTransport(scopeInfo.botId)?.state?.botOpenId?.trim() || undefined

    // Case 1: Explicit askId stop (strictly scoped to current chatId).
    if (inferredAskId && !targetQuery) {
      if (!this.localBus) {
        throw new PeerCollabError('peer_stop_unavailable', '同机协作总线未就绪，无法停止后台问询', 503)
      }
      const askCancel = this.localBus.cancelTargetPeerAsks({
        chatId: scopeInfo.chatId,
        askId: inferredAskId,
        reason: `精准停止后台委派 ${inferredAskId}`,
      })
      const targetMeta = askCancel.matchedTargets[0]
      const targetName = targetMeta?.botName || inferredAskId
      const stopped = askCancel.cancelledCount > 0
      if (stopped) {
        this.host.store.recordPeerCollabEvent?.({
          kind: 'cancel',
          mode: 'local',
          fromBotId: scopeInfo.botId,
          ...(selfOpenId ? { fromOpenId: selfOpenId } : {}),
          ...(targetMeta?.botId ? { toBotId: targetMeta.botId } : {}),
          ...(targetMeta?.openId ? { toOpenId: targetMeta.openId } : {}),
          chatId: scopeInfo.chatId,
          ...(threadAnchor ? { threadAnchor } : {}),
          status: 'cancelled',
          summary: `精准停止后台问询 ${inferredAskId}（目标：${targetName}）`,
        })
      }
      return {
        stopped,
        botId: scopeInfo.botId,
        chatId: scopeInfo.chatId,
        scope: 'ask',
        target: {
          ...(targetMeta?.botId ? { botId: targetMeta.botId } : {}),
          ...(targetMeta?.openId ? { openId: targetMeta.openId } : {}),
          name: targetName,
        },
        cancelledAsks: askCancel.cancelledCount,
        cancelledAskIds: askCancel.cancelledAskIds,
        cancelledTurns: 0,
        message: stopped
          ? `已精准停止「${targetName}」的后台问询（${inferredAskId}），其他伙伴不受影响。`
          : `未找到运行中的后台问询 "${inferredAskId}"（可能已结束或不属于当前群聊）。`,
      }
    }

    // Case 2: Target peer stop (supports whitelisted peer or self).
    const cleanQuery = targetQuery.replace(/^@/, '')
    const queryLower = cleanQuery.toLowerCase()
    const isSelfTarget =
      Boolean(selfBot) &&
      (cleanQuery === scopeInfo.botId ||
        (selfOpenId && cleanQuery === selfOpenId) ||
        queryLower === selfBot!.name.trim().toLowerCase() ||
        cleanQuery === selfBot!.larkAppId)

    let targetBotId: string | undefined
    let targetOpenId: string | undefined
    let targetName: string

    if (isSelfTarget && selfBot) {
      targetBotId = selfBot.id
      targetOpenId = selfOpenId
      targetName = selfBot.name
    } else {
      const peer = resolveTargetCollabPeer(listed.peers, cleanQuery)
      if (!peer) {
        throw new PeerCollabError(
          'peer_not_whitelisted',
          `目标伙伴 "${targetQuery}" 不在本群多智能体协作白名单中，请先运行 \`workmate peer list\` 确认伙伴名称`,
          403,
        )
      }
      if (!peer.isLocal || !peer.localBotId) {
        throw new PeerCollabError(
          'peer_stop_local_only',
          `目标伙伴「${peer.name}」为跨机部署，无法从本机直接终止；请在飞书话题中直接发送 \`@${peer.name} /stop\` 精准停止该伙伴`,
          400,
        )
      }
      targetBotId = peer.localBotId
      targetOpenId = peer.openId
      targetName = peer.name
    }

    let cancelledAsks = 0
    let cancelledAskIds: readonly string[] = []
    if ((effectiveScope === 'all' || effectiveScope === 'ask') && this.localBus) {
      const askCancel = this.localBus.cancelTargetPeerAsks({
        chatId: scopeInfo.chatId,
        ...(inferredAskId ? { askId: inferredAskId } : {}),
        ...(targetBotId ? { targetBotId } : {}),
        ...(targetOpenId ? { targetOpenId } : {}),
        ...(threadAnchor ? { threadAnchor } : {}),
        reason: `精准停止单个协作伙伴「${targetName}」`,
      })
      cancelledAsks = askCancel.cancelledCount
      cancelledAskIds = askCancel.cancelledAskIds
    }

    let cancelledTurns = 0
    if ((effectiveScope === 'all' || effectiveScope === 'turn') && targetBotId) {
      const inbound = this.host.getInbound()
      if (typeof inbound.cancelThreadForBot === 'function') {
        cancelledTurns = await inbound.cancelThreadForBot({
          botId: targetBotId,
          chatId: scopeInfo.chatId,
          ...(input.threadId ? { threadId: input.threadId } : scopeInfo.threadId ? { threadId: scopeInfo.threadId } : {}),
          ...(input.rootId ? { rootId: input.rootId } : {}),
          ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
        })
      }
    }

    const stopped = cancelledAsks > 0 || cancelledTurns > 0
    if (stopped) {
      const parts: string[] = []
      if (cancelledAsks > 0) parts.push(`${cancelledAsks} 个后台问询`)
      if (cancelledTurns > 0) parts.push(`${cancelledTurns} 个执行轮次`)
      this.host.store.recordPeerCollabEvent?.({
        kind: 'cancel',
        mode: 'local',
        fromBotId: scopeInfo.botId,
        ...(selfOpenId ? { fromOpenId: selfOpenId } : {}),
        ...(targetBotId ? { toBotId: targetBotId } : {}),
        ...(targetOpenId ? { toOpenId: targetOpenId } : {}),
        chatId: scopeInfo.chatId,
        ...(threadAnchor ? { threadAnchor } : {}),
        status: 'cancelled',
        summary: `精准停止「${targetName}」（取消 ${parts.join('、')}）`,
      })
    }

    const detailParts: string[] = []
    if (cancelledAsks > 0) detailParts.push(`${cancelledAsks} 个后台问询`)
    if (cancelledTurns > 0) detailParts.push(`${cancelledTurns} 个执行轮次`)

    return {
      stopped,
      botId: scopeInfo.botId,
      chatId: scopeInfo.chatId,
      scope: effectiveScope,
      target: {
        ...(targetBotId ? { botId: targetBotId } : {}),
        ...(targetOpenId ? { openId: targetOpenId } : {}),
        name: targetName,
      },
      cancelledAsks,
      cancelledAskIds,
      cancelledTurns,
      message: stopped
        ? `已精准停止「${targetName}」（取消 ${detailParts.join('、')}），其他伙伴不受影响。`
        : `「${targetName}」当前没有运行中的任务。`,
    }
  }

  private resolveScopedTarget(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly chatId?: string
    readonly enforceCliScope?: boolean
  }): {
    readonly canonicalSessionId?: string
    readonly botId: string
    readonly chatId: string
    readonly replyToMessageId?: string
    readonly replyInThread?: boolean
    readonly threadId?: string
    readonly routeKey?: string
  } {
    const facade = this.host.getFacade()
    const identity = facade.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const ctxInfo = facade.resolveAgentContext(input.sessionId, input.externalSessionId)
    const explicitBotId = input.botId?.trim() || undefined
    const explicitChatId = input.chatId?.trim() || undefined

    if (input.enforceCliScope) {
      if (!identity.provided || !ctxInfo.bound || !ctxInfo.botId || !ctxInfo.chatId) {
        throw new PeerCollabError(
          'peer_missing_session',
          'CLI 调用多智能体协作命令必须位于已绑定的群聊会话上下文中',
          400,
        )
      }
      if (explicitBotId && explicitBotId !== ctxInfo.botId) {
        throw new PeerCollabError(
          'peer_cross_scope_forbidden',
          '禁止跨数字伙伴调用多智能体协作命令',
          403,
        )
      }
      if (explicitChatId && explicitChatId !== ctxInfo.chatId) {
        throw new PeerCollabError(
          'peer_cross_scope_forbidden',
          '禁止跨群聊调用多智能体协作命令',
          403,
        )
      }
      return {
        ...(identity.canonicalSessionId ? { canonicalSessionId: identity.canonicalSessionId } : {}),
        botId: ctxInfo.botId,
        chatId: ctxInfo.chatId,
        ...(ctxInfo.replyToMessageId ? { replyToMessageId: ctxInfo.replyToMessageId } : {}),
        ...(ctxInfo.replyInThread !== undefined ? { replyInThread: ctxInfo.replyInThread } : {}),
        ...(ctxInfo.threadId ? { threadId: ctxInfo.threadId } : {}),
        ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
      }
    }

    const botId = explicitBotId || ctxInfo.botId
    const chatId = explicitChatId || ctxInfo.chatId
    if (!botId || !chatId) {
      throw new PeerCollabError(
        'peer_missing_target',
        '缺少目标数字伙伴或群聊上下文（需在群聊会话中运行或显式传入 botId 与 chatId）',
        400,
      )
    }
    return {
      ...(identity.canonicalSessionId ? { canonicalSessionId: identity.canonicalSessionId } : {}),
      botId,
      chatId,
      ...(ctxInfo.replyToMessageId ? { replyToMessageId: ctxInfo.replyToMessageId } : {}),
      ...(ctxInfo.replyInThread !== undefined ? { replyInThread: ctxInfo.replyInThread } : {}),
      ...(ctxInfo.threadId ? { threadId: ctxInfo.threadId } : {}),
      ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
    }
  }

  private resolveGroupPeersSnapshot(botId: string, chatId: string): {
    readonly collab: GroupCollabConfig
    readonly peers: readonly ResolvedCollabPeer[]
  } {
    const group = this.host.store.getGroup(botId, chatId)
    const collab = group?.collab ?? DEFAULT_GROUP_COLLAB_CONFIG
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()

    const peers: ResolvedCollabPeer[] = collab.peers.map((peer) => {
      const local = findLocalBotByPeer(peer, statuses, bots)
      const isLocal = Boolean(local)
      const connected = Boolean(local?.status?.connected)
      const localReady = Boolean(local && local.bot.enabled && connected)
      return {
        openId: peer.openId,
        name: peer.name || local?.bot.name || peer.openId,
        ...(peer.larkAppId || local?.bot.larkAppId
          ? { larkAppId: peer.larkAppId || local?.bot.larkAppId }
          : {}),
        roleSummary: peer.roleSummary || (local ? summarizeBotRole(local.bot) : ''),
        allowHandoff: peer.allowHandoff !== false,
        allowAsk: peer.allowAsk !== false,
        isLocal,
        ...(local ? { localBotId: local.bot.id } : {}),
        connected,
        mode: localReady && this.localHandoffHandler ? 'local' : 'feishu',
      }
    })

    return { collab, peers }
  }

  resolvePromptCollabRoster(input: {
    readonly botId: string
    readonly chatId: string
    readonly selfBotOpenId?: string
  }): CollabPeerRosterSnapshot | undefined {
    const { collab, peers } = this.resolveGroupPeersSnapshot(input.botId, input.chatId)
    if (!collab.enabled || peers.length === 0) return undefined

    const selfBot = this.host.store.getBot(input.botId)
    const selfStatus = this.host.connections
      .listBotStatuses()
      .find((s) => s.botId === input.botId)
    const selfOpenId = (input.selfBotOpenId || selfStatus?.botOpenId || '').trim()
    const selfAppId = selfBot?.larkAppId?.trim() || ''

    const filteredPeers = peers.filter(
      (p) =>
        p.localBotId !== input.botId &&
        (!selfOpenId || p.openId !== selfOpenId) &&
        (!selfAppId || p.larkAppId !== selfAppId),
    )
    if (filteredPeers.length === 0) return undefined

    const coordOpenId = collab.coordinatorOpenId?.trim() || ''
    const isSelfCoordinator = Boolean(coordOpenId && selfOpenId && coordOpenId === selfOpenId)
    const coordPeer =
      coordOpenId && !isSelfCoordinator
        ? filteredPeers.find((p) => p.openId === coordOpenId)
        : undefined
    const rosterEntries: CollabPeerRosterEntry[] = filteredPeers.map((p) => ({
      name: p.name,
      openId: p.openId,
      ...(p.localBotId ? { localBotId: p.localBotId } : {}),
      ...(p.roleSummary ? { roleSummary: p.roleSummary } : {}),
      mode: p.mode,
      allowHandoff: p.allowHandoff,
      allowAsk: p.allowAsk,
      ...(coordOpenId && p.openId === coordOpenId ? { isCoordinator: true } : {}),
    }))

    return {
      peers: rosterEntries,
      selfRole: isSelfCoordinator ? 'coordinator' : 'member',
      ...(coordPeer ? { coordinatorName: coordPeer.name } : {}),
      maxHops: collab.maxHops,
    }
  }

  listGroupPeers(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly chatId?: string
    readonly enforceCliScope?: boolean
  }): ListGroupPeersResult {
    const scope = this.resolveScopedTarget(input)
    const { collab, peers } = this.resolveGroupPeersSnapshot(scope.botId, scope.chatId)

    return {
      botId: scope.botId,
      chatId: scope.chatId,
      enabled: Boolean(collab.enabled),
      maxHops: collab.maxHops,
      ...(collab.coordinatorOpenId ? { coordinatorOpenId: collab.coordinatorOpenId } : {}),
      multiMentionWaitSec: collab.multiMentionWaitSec,
      peers,
    }
  }

  async listGroupCollabCandidates(botId: string, chatId: string): Promise<GroupCollabCandidate[]> {
    const selfBot = this.host.store.getBot(botId)
    if (!selfBot) {
      throw new PeerCollabError('bot_not_found', `未找到数字伙伴 "${botId}"`, 404)
    }
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()
    const selfStatus = statuses.find((s) => s.botId === botId)
    const selfOpenId = selfStatus?.botOpenId?.trim() || ''
    const selfAppId = selfBot.larkAppId.trim()
    const existingGroup = this.host.store.getGroup(botId, chatId)
    const existingPeersByOpenId = new Map(
      (existingGroup?.collab?.peers ?? []).map((p) => [p.openId.trim(), p]),
    )

    const members = await this.host.connections
      .listGroupMembers(botId, chatId, { includeAvatars: true })
      .catch(() => [])

    const candidates = new Map<string, GroupCollabCandidate>()

    const upsertCandidate = (raw: {
      readonly openId: string
      readonly name: string
      readonly larkAppId?: string
      readonly avatarUrl?: string
      readonly roleSummary?: string
    }) => {
      const openId = raw.openId.trim()
      if (!openId) return
      if (selfOpenId && openId === selfOpenId) return
      if (raw.larkAppId && selfAppId && raw.larkAppId.trim() === selfAppId) return

      const local = findLocalBotByPeer(
        { openId, ...(raw.larkAppId ? { larkAppId: raw.larkAppId } : {}) },
        statuses,
        bots,
      )
      if (local?.bot.id === botId) return

      const prev = candidates.get(openId)
      const existingPeer = existingPeersByOpenId.get(openId)
      const resolvedAppId = raw.larkAppId?.trim() || local?.bot.larkAppId || prev?.larkAppId
      const resolvedAvatar =
        raw.avatarUrl?.trim() ||
        local?.status?.avatarUrl ||
        local?.bot.avatarUrl?.trim() ||
        prev?.avatarUrl
      const defaultRoleSummary =
        existingPeer?.roleSummary?.trim() ||
        raw.roleSummary?.trim() ||
        (local ? summarizeBotRole(local.bot) : '') ||
        prev?.defaultRoleSummary ||
        ''

      candidates.set(openId, {
        openId,
        name: raw.name.trim() || local?.bot.name || prev?.name || openId,
        ...(resolvedAppId ? { larkAppId: resolvedAppId } : {}),
        ...(resolvedAvatar ? { avatarUrl: resolvedAvatar } : {}),
        isLocal: Boolean(local),
        ...(local ? { localBotId: local.bot.id } : {}),
        ...(local ? { connected: Boolean(local.status?.connected) } : {}),
        ...(defaultRoleSummary ? { defaultRoleSummary } : {}),
      })
    }

    for (const member of members) {
      if (member.memberType !== 'bot') continue
      upsertCandidate({
        openId: member.openId,
        name: member.name,
        ...(member.larkAppId ? { larkAppId: member.larkAppId } : {}),
        ...(member.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
      })
    }

    // Preserve already-saved peers even if transient member discovery omitted them.
    for (const peer of existingGroup?.collab?.peers ?? []) {
      upsertCandidate({
        openId: peer.openId,
        name: peer.name,
        ...(peer.larkAppId ? { larkAppId: peer.larkAppId } : {}),
        ...(peer.roleSummary ? { roleSummary: peer.roleSummary } : {}),
      })
    }

    // Include other local WorkMate bots known to be in the same chat when their openId is known.
    const discovered = this.host.store.configRepo.getDiscoveredChats()
    for (const otherBot of bots) {
      if (otherBot.id === botId) continue
      const inSameChat =
        Boolean(this.host.store.getGroup(otherBot.id, chatId)) ||
        discovered.has(`${otherBot.id}:${chatId}`)
      if (!inSameChat) continue
      const otherStatus = statuses.find((s) => s.botId === otherBot.id)
      const otherOpenId = otherStatus?.botOpenId?.trim()
      if (!otherOpenId) continue
      upsertCandidate({
        openId: otherOpenId,
        name: otherBot.name,
        larkAppId: otherBot.larkAppId,
        ...(otherStatus?.avatarUrl || otherBot.avatarUrl
          ? { avatarUrl: otherStatus?.avatarUrl || otherBot.avatarUrl }
          : {}),
        roleSummary: summarizeBotRole(otherBot),
      })
    }

    return [...candidates.values()].sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }

  async syncLocalPeerGroupConfigs(
    sourceBotId: string,
    chatId: string,
    sourceCollab: GroupCollabConfig,
  ): Promise<string[]> {
    const sourceBot = this.host.store.getBot(sourceBotId)
    if (!sourceBot) return []
    const sourceGroup = this.host.store.getGroup(sourceBotId, chatId)
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()

    let sourceOpenId = statuses.find((s) => s.botId === sourceBotId)?.botOpenId?.trim() || ''
    if (!sourceOpenId) {
      const profile = await withTimeout(
        this.host.connections.transportFor(sourceBot).fetchBotProfile().catch(() => undefined),
        PROFILE_FETCH_TIMEOUT_MS,
      )
      sourceOpenId = profile?.openId?.trim() || ''
    }

    const participants = new Map<string, CollabPeerEntry>()
    for (const peer of sourceCollab.peers) {
      const id = peer.openId.trim()
      if (!id) continue
      participants.set(id, { ...peer, openId: id })
    }
    if (sourceOpenId && !participants.has(sourceOpenId)) {
      participants.set(sourceOpenId, {
        openId: sourceOpenId,
        name: sourceBot.name,
        larkAppId: sourceBot.larkAppId,
        localBotId: sourceBot.id,
        roleSummary: summarizeBotRole(sourceBot),
        allowHandoff: true,
        allowAsk: true,
      })
    }

    const syncedBotIds: string[] = []
    for (const peer of sourceCollab.peers) {
      const local = findLocalBotByPeer(peer, statuses, bots)
      if (!local || local.bot.id === sourceBotId) continue

      const targetBot = local.bot
      const targetOpenId = local.status?.botOpenId?.trim() || peer.openId.trim()
      const existingTarget = this.host.store.getGroup(targetBot.id, chatId)
      const existingRoleByOpenId = new Map(
        (existingTarget?.collab?.peers ?? []).map((p) => [p.openId.trim(), p.roleSummary]),
      )

      const mirroredPeers: CollabPeerEntry[] = []
      for (const entry of participants.values()) {
        if (entry.openId === targetOpenId) continue
        if (entry.larkAppId && entry.larkAppId === targetBot.larkAppId) continue
        const preservedRole = existingRoleByOpenId.get(entry.openId)?.trim() || ''
        mirroredPeers.push({
          ...entry,
          roleSummary: entry.roleSummary.trim() || preservedRole,
        })
      }

      const mirroredCollab: GroupCollabConfig = {
        enabled: sourceCollab.enabled,
        coordinatorOpenId: sourceCollab.coordinatorOpenId || '',
        maxHops: sourceCollab.maxHops,
        multiMentionWaitSec: sourceCollab.multiMentionWaitSec,
        peers: mirroredPeers,
      }

      this.host.store.upsertGroup({
        ...(existingTarget ?? {
          botId: targetBot.id,
          chatId,
          chatName:
            sourceGroup?.chatName || this.host.store.resolveChatName(targetBot.id, chatId) || '',
          enabled: true,
        }),
        collab: mirroredCollab,
      })
      syncedBotIds.push(targetBot.id)
    }

    return syncedBotIds
  }

  async resolveInboundCollabSnapshot(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
  ): Promise<PeerCollabInboundSnapshot> {
    if (!group.collab?.enabled) return {}
    const threadRef = msg.threadId?.trim() || msg.rootId?.trim()
    if (!threadRef || typeof transport.listMessages !== 'function') {
      return {}
    }

    const history = await withTimeout(
      transport
        .listMessages({ chatId: msg.chatId, threadId: threadRef, limit: 20 })
        .catch(() => undefined),
      THREAD_HISTORY_FETCH_TIMEOUT_MS,
    )
    if (!history || history.length === 0) return {}

    const allowedPeerOpenIds = new Set(
      group.collab.peers.map((p) => p.openId.trim()).filter(Boolean),
    )
    const remotePriorHops = countPriorPeerCollabHops(history, {
      currentMessageId: msg.messageId,
      ...(msg.senderOpenId ? { currentSenderOpenId: msg.senderOpenId } : {}),
      allowedPeerOpenIds,
      ...(transport.state?.botOpenId || msg.botOpenId
        ? { selfBotOpenId: transport.state?.botOpenId ?? msg.botOpenId }
        : {}),
    })
    const originHuman = findLastHumanSenderInHistory(history)

    return {
      remotePriorHops,
      ...(originHuman ? { originHuman } : {}),
    }
  }

  async stageOrDispatchHandoff(
    input: StageOrDispatchHandoffInput,
  ): Promise<StageOrDispatchHandoffResult> {
    const scope = this.resolveScopedTarget({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.enforceCliScope ? { enforceCliScope: true } : {}),
    })
    const summary = input.summary?.trim() ?? ''
    if (!summary) {
      throw new PeerCollabError('missing_summary', '交棒摘要（--summary）不能为空', 400)
    }
    if (summary.length > MAX_HANDOFF_SUMMARY_CHARS) {
      throw new PeerCollabError(
        'summary_too_long',
        `交棒摘要不能超过 ${MAX_HANDOFF_SUMMARY_CHARS} 字，大段内容请写入飞书文档或 Git PR 后通过 --doc/--pr 引用`,
        400,
      )
    }

    const listed = this.listGroupPeers({
      botId: scope.botId,
      chatId: scope.chatId,
    })
    if (!listed.enabled) {
      throw new PeerCollabError(
        'collab_disabled',
        '当前群聊未开启多智能体协作（可在群配置「实验性 → 多智能体协作」中启用）',
        403,
      )
    }

    const target = resolveTargetCollabPeer(listed.peers, input.to)
    if (!target) {
      throw new PeerCollabError(
        'peer_not_whitelisted',
        `目标伙伴 "${input.to}" 不在本群多智能体协作白名单中，请先运行 \`workmate peer list\` 查看允许交棒的伙伴`,
        403,
      )
    }
    if (!target.allowHandoff) {
      throw new PeerCollabError(
        'peer_handoff_disabled',
        `目标伙伴「${target.name}」已禁用交棒权限`,
        403,
      )
    }
    const selfBot = this.host.store.getBot(scope.botId)
    const selfStatus = this.host.connections
      .listBotStatuses()
      .find((s) => s.botId === scope.botId)
    if (
      target.localBotId === scope.botId ||
      (selfStatus?.botOpenId && target.openId === selfStatus.botOpenId) ||
      (selfBot && target.larkAppId && target.larkAppId === selfBot.larkAppId)
    ) {
      throw new PeerCollabError('peer_self_handoff_forbidden', '不能向自己交棒', 400)
    }

    const artifacts = normalizePeerArtifacts(input.artifacts, MAX_PEER_ARTIFACTS)
    const hasContextFileRef = artifacts.some((a) => a.kind === 'context_file')
    if (hasContextFileRef && (target.mode !== 'local' || input.immediate === true)) {
      throw new PeerCollabError(
        'context_file_local_only',
        target.mode !== 'local'
          ? `目标伙伴「${target.name}」不在本机或当前未连接，--context-file 仅支持同机共享路径引用；跨机交棒请改用 --file 上传附件或 --doc 飞书文档`
          : '--immediate 会直接向飞书发送公开交棒消息，禁止携带 --context-file 本地路径引用；请去掉 --immediate 走同机直通，或改用 --file 上传附件',
        400,
      )
    }
    const files = normalizeFiles(input.files)
    const pending: PendingPeerHandoff = {
      targetOpenId: target.openId,
      targetName: target.name,
      ...(target.localBotId ? { targetLocalBotId: target.localBotId } : {}),
      ...(target.larkAppId ? { targetAppId: target.larkAppId } : {}),
      mode: target.mode,
      summary,
      artifacts,
      files,
      stagedAtMs: Date.now(),
    }

    const inbound = this.host.getInbound()
    if (scope.canonicalSessionId) {
      if (!input.immediate) {
        const staged = inbound.stagePendingHandoff(scope.canonicalSessionId, pending)
        if (staged.finalRoundBlocked) {
          throw new PeerCollabError(
            'peer_collab_final_round',
            '当前为多智能体协作收尾轮（final_round），禁止继续交棒，请汇总结论并 @发起人 拍板',
            409,
          )
        }
        if (staged.matched) {
          return {
            staged: true,
            dispatched: false,
            mode: pending.mode,
            botId: scope.botId,
            chatId: scope.chatId,
            target: {
              openId: target.openId,
              name: target.name,
              ...(target.localBotId ? { localBotId: target.localBotId } : {}),
            },
            message: `已暂存向「${target.name}」的交棒请求，将在本轮主回复发送后自动投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`,
          }
        }
      } else if (inbound.isSessionInFinalCollabRound(scope.canonicalSessionId)) {
        throw new PeerCollabError(
          'peer_collab_final_round',
          '当前为多智能体协作收尾轮（final_round），禁止继续交棒，请汇总结论并 @发起人 拍板',
          409,
        )
      }
    }

    if (!selfBot) {
      throw new PeerCollabError('bot_not_found', `未找到数字伙伴 "${scope.botId}"`, 404)
    }
    const transport = this.host.connections.transportFor(selfBot)
    const sentIds = await this.dispatchFeishuHandoff({
      bot: selfBot,
      transport,
      chatId: scope.chatId,
      ...(scope.replyToMessageId ? { replyToMessageId: scope.replyToMessageId } : {}),
      replyInThread: Boolean(scope.replyInThread || scope.threadId),
      ...(scope.threadId || scope.replyToMessageId
        ? { threadAnchor: scope.threadId || scope.replyToMessageId }
        : {}),
      ...(scope.canonicalSessionId ? { sessionId: scope.canonicalSessionId } : {}),
      ...(scope.routeKey ? { routeKey: scope.routeKey } : {}),
      pending,
      hopIndex: 0,
    })

    return {
      staged: false,
      dispatched: true,
      mode: 'feishu',
      botId: scope.botId,
      chatId: scope.chatId,
      target: {
        openId: target.openId,
        name: target.name,
        ...(target.localBotId ? { localBotId: target.localBotId } : {}),
      },
      messageIds: sentIds,
      message: `已立即向「${target.name}」发送飞书交棒消息`,
    }
  }

  async dispatchStagedHandoff(input: PeerHandoffDispatchInput): Promise<void> {
    const { bot, transport, msg, decision, pending, traceId, sessionId, deliveredRouteKey, sentReply } =
      input

    if (pending.mode === 'local' && this.localHandoffHandler) {
      const startedMs = Date.now()
      try {
        const res = await this.localHandoffHandler(input)
        if (res.delivered) {
          this.host.store.recordPeerCollabEvent({
            kind: 'handoff',
            mode: 'local',
            fromBotId: bot.id,
            ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
            ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
            toOpenId: pending.targetOpenId,
            chatId: msg.chatId,
            threadAnchor:
              sentReply?.threadId || sentReply?.rootId || resolvePeerCollabThreadAnchor(msg),
            traceId,
            hopCount: input.hopIndex,
            status: 'ok',
            durationMs: Date.now() - startedMs,
            summary: pending.summary,
            ...(pending.artifacts.length > 0 ? { artifacts: pending.artifacts } : {}),
          })
          return
        }
      } catch (err) {
        this.host.ctx.logger.warn(
          `[workmate][trace=${traceId}][bot=${bot.id}] local peer handoff failed, falling back to Feishu: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    const rootOrExisting = sentReply?.rootId || msg.rootId
    const replyInThread = Boolean(
      sentReply?.threadId || msg.threadId || decision.replyMode === 'new-topic',
    )
    const replyToMessageId = rootOrExisting || sentReply?.messageId || msg.messageId
    const threadAnchor =
      sentReply?.threadId || sentReply?.rootId || resolvePeerCollabThreadAnchor(msg)

    await this.dispatchFeishuHandoff({
      bot,
      transport,
      chatId: msg.chatId,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      replyInThread,
      threadAnchor,
      sessionId,
      traceId,
      routeKey: deliveredRouteKey,
      pending,
      hopIndex: input.hopIndex,
    })
  }

  private async dispatchFeishuHandoff(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly chatId: string
    readonly replyToMessageId?: string
    readonly replyInThread: boolean
    readonly threadAnchor?: string
    readonly sessionId?: string
    readonly traceId?: string
    readonly routeKey?: string
    readonly pending: PendingPeerHandoff
    readonly hopIndex: number
  }): Promise<string[]> {
    const startedMs = Date.now()
    const { bot, transport, chatId, replyToMessageId, replyInThread, pending } = input
    const messageIds: string[] = []
    const effectiveArtifacts: PeerArtifactRef[] = [...pending.artifacts]

    try {
      for (const file of pending.files) {
        const buf = Buffer.from(file.dataBase64, 'base64')
        const uploaded = await transport.uploadFileBuffer(buf, file.fileName)
        const sentFile = await transport.sendProactiveMessage({
          receiveIdType: 'chat_id',
          receiveId: chatId,
          ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
          msgType: 'file',
          content: JSON.stringify({ file_key: uploaded.fileKey }),
        })
        if (sentFile.messageId) messageIds.push(sentFile.messageId)
        effectiveArtifacts.push({ kind: 'file', value: file.fileName })
      }

      // Cross-host handoff MUST use native `msg_type: 'text'` with `<at user_id="...">`
      // so Feishu reliably populates `event.message.mentions` for the target bot.
      const text = formatFeishuHandoffMessageText({
        targetOpenId: pending.targetOpenId,
        targetName: pending.targetName,
        summary: pending.summary,
        artifacts: effectiveArtifacts,
      })
      const sent = await transport.sendProactiveMessage({
        receiveIdType: 'chat_id',
        receiveId: chatId,
        ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
        msgType: 'text',
        content: JSON.stringify({ text }),
      })
      if (sent.messageId) messageIds.push(sent.messageId)

      this.host.store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'feishu',
        fromBotId: bot.id,
        ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
        ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
        toOpenId: pending.targetOpenId,
        chatId,
        ...(input.threadAnchor ? { threadAnchor: input.threadAnchor } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        hopCount: input.hopIndex,
        status: 'ok',
        durationMs: Date.now() - startedMs,
        summary: pending.summary,
        ...(effectiveArtifacts.length > 0 ? { artifacts: effectiveArtifacts } : {}),
      })
      this.host.store.recordEvent({
        botId: bot.id,
        chatId,
        ...(input.routeKey ? { routeKey: input.routeKey } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        kind: 'lifecycle',
        summary: `多智能体交棒 → ${pending.targetName}（feishu，${pending.summary.slice(0, 60)}）`,
      })
      return messageIds
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      this.host.ctx.logger.error(
        `[workmate][bot=${bot.id}] peer handoff to "${pending.targetName}" failed: ${errorMsg}`,
      )
      this.host.store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'feishu',
        fromBotId: bot.id,
        ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
        ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
        toOpenId: pending.targetOpenId,
        chatId,
        ...(input.threadAnchor ? { threadAnchor: input.threadAnchor } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        hopCount: input.hopIndex,
        status: 'error',
        durationMs: Date.now() - startedMs,
        summary: `${pending.summary}（失败：${errorMsg}）`,
        ...(effectiveArtifacts.length > 0 ? { artifacts: effectiveArtifacts } : {}),
      })
      throw err
    }
  }
}
