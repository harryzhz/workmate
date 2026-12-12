import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GROUP_COLLAB_CONFIG,
  buildRouteKey,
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
  type LarkChatMember,
  type LarkGroupConfig,
  type PeerArtifactRef,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { AgentToolFacade } from '../agent-tool-facade.js'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import { createTraceId } from '../inbound/turn-state-registry.js'
import type { ScheduleNotifier } from '../schedule-notifier.js'
import type { LarkBridgeStore } from '../store.js'
import type { CrossHostBackoffCoordinator } from './backoff-coordinator.js'
import type {
  ListGroupPeersResult,
  LocalPeerBusPort,
  PeerCollabServicePort,
  ResolvedCollabPeer,
} from './contracts.js'
import {
  MAX_PEER_ARTIFACTS,
  PeerCollabError,
  findLocalBotByPeer,
  normalizePeerArtifacts,
  resolveTargetCollabPeer,
  withTimeout,
} from './helpers.js'
import { OriginHumanResolver } from './origin-human-resolver.js'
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
  SchedulePeerCollabBridge,
  ScheduledPeerHandoffDispatchInput,
} from './types.js'

export {
  PeerCollabError,
  type ListGroupPeersResult,
  type LocalPeerBusPort,
  type PeerCollabServicePort,
  type ResolvedCollabPeer,
}

const THREAD_HISTORY_FETCH_TIMEOUT_MS = 1_500
const THREAD_HISTORY_FETCH_LIMIT = 50
const PROFILE_FETCH_TIMEOUT_MS = 2_000
const MAX_HANDOFF_SUMMARY_CHARS = 2_000
const MAX_HANDOFF_FILES = 5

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
  readonly replacedPrevious?: boolean
  readonly messageIds?: readonly string[]
  readonly message: string
}

export type LocalPeerHandoffHandler = (
  input: PeerHandoffDispatchInput,
) => Promise<{ readonly delivered: boolean; readonly messageId?: string; readonly eventRecorded?: boolean }>

export interface PeerCollabServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly getFacade: () => AgentToolFacade
  readonly getInbound: () => InboundPipeline
  readonly getSchedules?: () => ScheduleNotifier
}

function summarizeBotRole(bot: LarkBotConfig): string {
  const roleName = bot.role?.enabled ? bot.role.name.trim() : ''
  if (roleName) return roleName.slice(0, 80)
  const desc = bot.description.trim().replace(/\s+/g, ' ')
  if (desc) return desc.slice(0, 80)
  return ''
}

function findMatchingPeerEntry(
  peers: readonly CollabPeerEntry[],
  query: {
    readonly openId?: string
    readonly localBotId?: string
    readonly larkAppId?: string
  },
): CollabPeerEntry | undefined {
  const cleanOpenId = query.openId?.trim() || ''
  if (cleanOpenId) {
    const byOpenId = peers.find((p) => p.openId.trim() === cleanOpenId)
    if (byOpenId) return byOpenId
  }
  const cleanLocalBotId = query.localBotId?.trim() || ''
  if (cleanLocalBotId) {
    const byLocalBot = peers.find((p) => p.localBotId?.trim() === cleanLocalBotId)
    if (byLocalBot) return byLocalBot
  }
  const cleanAppId = query.larkAppId?.trim() || ''
  if (cleanAppId) {
    const byAppId = peers.find((p) => p.larkAppId?.trim() === cleanAppId)
    if (byAppId) return byAppId
  }
  return undefined
}

function resolvePeerOpenIdInTargetApp(
  participant: {
    readonly sourceOpenId: string
    readonly name: string
    readonly localBotId?: string
    readonly larkAppId?: string
  },
  targetBotMembers: readonly LarkChatMember[],
  existingTargetPeers: readonly CollabPeerEntry[],
): string {
  const cleanAppId = participant.larkAppId?.trim() || ''
  if (cleanAppId) {
    const byApp = targetBotMembers.find(
      (m) => m.larkAppId?.trim() === cleanAppId && m.openId.trim(),
    )
    if (byApp) return byApp.openId.trim()
  }

  const cleanName = participant.name.trim()
  if (cleanName) {
    const sameNameMembers = targetBotMembers.filter(
      (m) =>
        m.name.trim() === cleanName &&
        m.openId.trim() &&
        (!cleanAppId || !m.larkAppId?.trim()),
    )
    if (sameNameMembers.length === 1) {
      return sameNameMembers[0]!.openId.trim()
    }
  }

  const cleanSourceOpenId = participant.sourceOpenId.trim()
  if (cleanSourceOpenId) {
    const byOpenId = targetBotMembers.find((m) => m.openId.trim() === cleanSourceOpenId)
    if (byOpenId) return byOpenId.openId.trim()
  }

  // Prefer target bot's existing app-scoped openId by stable cross-app identity
  // (localBotId / larkAppId) before falling back to sourceOpenId.
  const existing = findMatchingPeerEntry(existingTargetPeers, {
    ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
    ...(cleanAppId ? { larkAppId: cleanAppId } : {}),
    ...(cleanSourceOpenId ? { openId: cleanSourceOpenId } : {}),
  })
  if (existing?.openId.trim()) {
    return existing.openId.trim()
  }

  return cleanSourceOpenId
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

export class PeerCollabService
  implements PeerCollabPipelineBridge, SchedulePeerCollabBridge, PeerCollabServicePort
{
  private localHandoffHandler?: LocalPeerHandoffHandler
  private localBus?: LocalPeerBusPort
  private crossHostMultiMentionHandler?: CrossHostMultiMentionHandler
  private crossHostBotMessageObserver?: (msg: InboundLarkMessage) => void
  private readonly originHumanResolver: OriginHumanResolver

  constructor(private readonly host: PeerCollabServiceHost) {
    this.originHumanResolver = new OriginHumanResolver(host.store, host.connections)
  }

  setLocalHandoffHandler(handler: LocalPeerHandoffHandler | undefined): void {
    this.localHandoffHandler = handler
  }

  attachLocalBus(bus: LocalPeerBusPort | undefined): void {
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

  cancelTargetBotLocalAsks(input: {
    readonly chatId: string
    readonly targetBotId: string
    readonly targetOpenId?: string
    readonly threadAnchors?: readonly string[]
    readonly reason?: string
  }): number {
    if (!this.localBus) return 0
    return this.localBus.cancelTargetPeerAsks({
      chatId: input.chatId,
      targetBotId: input.targetBotId,
      ...(input.targetOpenId ? { targetOpenId: input.targetOpenId } : {}),
      ...(input.threadAnchors && input.threadAnchors.length > 0
        ? { threadAnchors: input.threadAnchors }
        : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    }).cancelledCount
  }

  private resolveTargetBotSenderOpenId(
    sourceBotId: string,
    targetBotId: string,
    senderOpenId?: string,
    senderUnionId?: string,
  ): string | undefined {
    return this.originHumanResolver.resolveTargetBotSenderOpenId(
      sourceBotId,
      targetBotId,
      senderOpenId,
      senderUnionId,
    )
  }

  async cancelThreadCollabCascade(input: {
    readonly excludeBotId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly replyToMessageId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
  }): Promise<number> {
    const anchors = [input.rootId, input.threadId, input.replyToMessageId]
      .map((v) => v?.trim() ?? '')
      .filter(Boolean)
    let total = this.localBus?.cancelThreadAsks(input.chatId, anchors) ?? 0
    const inbound = this.host.getInbound()
    if (typeof inbound.cancelThreadForBot === 'function') {
      for (const otherBot of this.host.store.listBots()) {
        if (otherBot.id === input.excludeBotId) continue
        const otherGroup =
          typeof this.host.store.getEffectiveGroup === 'function'
            ? this.host.store.getEffectiveGroup(otherBot.id, input.chatId)
            : this.host.store.getGroup(otherBot.id, input.chatId)
        if (!otherGroup?.collab?.enabled) continue
        const mappedSenderOpenId = this.resolveTargetBotSenderOpenId(
          input.excludeBotId,
          otherBot.id,
          input.senderOpenId,
          input.senderUnionId,
        )
        const cancelled = await inbound.cancelThreadForBot({
          botId: otherBot.id,
          chatId: input.chatId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.rootId ? { rootId: input.rootId } : {}),
          ...(mappedSenderOpenId ? { senderOpenId: mappedSenderOpenId } : {}),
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
    const threadAnchors = [
      input.rootId,
      input.threadId,
      input.replyToMessageId,
      scopeInfo.rootId,
      scopeInfo.threadId,
      scopeInfo.replyToMessageId,
    ]
      .map((v) => v?.trim() ?? '')
      .filter(Boolean)
    const threadAnchor =
      input.rootId ||
      input.threadId ||
      input.replyToMessageId ||
      scopeInfo.rootId ||
      scopeInfo.threadId ||
      scopeInfo.replyToMessageId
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
          ...(scopeInfo.canonicalSessionId ? { fromSessionId: scopeInfo.canonicalSessionId } : {}),
          ...(targetMeta?.botId ? { toBotId: targetMeta.botId } : {}),
          ...(targetMeta?.openId ? { toOpenId: targetMeta.openId } : {}),
          chatId: scopeInfo.chatId,
          ...(threadAnchor ? { threadAnchor } : {}),
          ...(threadAnchor?.startsWith('omt_') ? { threadId: threadAnchor } : {}),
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
        ...(threadAnchors.length > 0 ? { threadAnchors } : {}),
        reason: `精准停止单个协作伙伴「${targetName}」`,
      })
      cancelledAsks = askCancel.cancelledCount
      cancelledAskIds = askCancel.cancelledAskIds
    }

    let cancelledTurns = 0
    if ((effectiveScope === 'all' || effectiveScope === 'turn') && targetBotId) {
      const inbound = this.host.getInbound()
      if (typeof inbound.cancelThreadForBot === 'function') {
        const mappedSenderOpenId = this.resolveTargetBotSenderOpenId(
          scopeInfo.botId,
          targetBotId,
          input.senderOpenId,
          input.senderUnionId,
        )
        const targetThreadId = input.threadId || scopeInfo.threadId
        const targetRootId = input.rootId || scopeInfo.rootId || scopeInfo.replyToMessageId
        cancelledTurns = await inbound.cancelThreadForBot({
          botId: targetBotId,
          chatId: scopeInfo.chatId,
          ...(targetThreadId ? { threadId: targetThreadId } : {}),
          ...(targetRootId ? { rootId: targetRootId } : {}),
          ...(mappedSenderOpenId ? { senderOpenId: mappedSenderOpenId } : {}),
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
        ...(scopeInfo.canonicalSessionId ? { fromSessionId: scopeInfo.canonicalSessionId } : {}),
        ...(targetBotId ? { toBotId: targetBotId } : {}),
        ...(targetOpenId ? { toOpenId: targetOpenId } : {}),
        chatId: scopeInfo.chatId,
        ...(threadAnchor ? { threadAnchor } : {}),
        ...(threadAnchor?.startsWith('omt_') ? { threadId: threadAnchor } : {}),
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
    readonly rootId?: string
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
      if (
        ctxInfo.source === 'schedule_session' &&
        ctxInfo.scheduleContext &&
        ctxInfo.scheduleContext.targets.length > 0
      ) {
        const selected = this.resolveScopedScheduleTarget(
          ctxInfo.scheduleContext.targets,
          explicitBotId,
          explicitChatId,
        )
        return {
          ...(identity.canonicalSessionId ? { canonicalSessionId: identity.canonicalSessionId } : {}),
          botId: selected.botId,
          chatId: selected.chatId,
          ...(ctxInfo.replyToMessageId ? { replyToMessageId: ctxInfo.replyToMessageId } : {}),
          ...(ctxInfo.replyInThread !== undefined ? { replyInThread: ctxInfo.replyInThread } : {}),
          ...(ctxInfo.threadId ? { threadId: ctxInfo.threadId } : {}),
          ...(ctxInfo.rootId ? { rootId: ctxInfo.rootId } : {}),
          ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
        }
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
        ...(ctxInfo.rootId ? { rootId: ctxInfo.rootId } : {}),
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
      ...(ctxInfo.rootId ? { rootId: ctxInfo.rootId } : {}),
      ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
    }
  }

  private resolveScopedScheduleTarget(
    targets: readonly { readonly botId: string; readonly chatId: string }[],
    explicitBotId?: string,
    explicitChatId?: string,
  ): { readonly botId: string; readonly chatId: string } {
    const seen = new Set<string>()
    const boundTargets: Array<{ readonly botId: string; readonly chatId: string }> = []
    for (const target of targets) {
      const botId = target.botId.trim()
      const chatId = target.chatId.trim()
      if (!botId || !chatId) continue
      const key = `${botId}:${chatId}`
      if (seen.has(key)) continue
      seen.add(key)
      boundTargets.push({ botId, chatId })
    }
    const matched = boundTargets.filter(
      (t) =>
        (!explicitBotId || t.botId === explicitBotId) &&
        (!explicitChatId || t.chatId === explicitChatId),
    )
    if (matched.length === 0) {
      throw new PeerCollabError(
        'peer_cross_scope_forbidden',
        '禁止跨出当前定时任务绑定目标范围调用多智能体协作命令',
        403,
      )
    }
    if (matched.length > 1) {
      throw new PeerCollabError(
        'peer_ambiguous_schedule_target',
        '当前定时任务绑定了多个目标，请显式传入 --chat（及必要时的 --bot）指定要协作的目标群聊',
        400,
      )
    }
    return matched[0]!
  }

  private resolveGroupPeersSnapshot(botId: string, chatId: string): {
    readonly collab: GroupCollabConfig
    readonly peers: readonly ResolvedCollabPeer[]
  } {
    const group =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(botId, chatId)
        : this.host.store.getGroup(botId, chatId)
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
    const existingPeers = existingGroup?.collab?.peers ?? []

    const members = await this.host.connections
      .listGroupMembers(botId, chatId, { includeAvatars: true })
      .catch(() => [])

    const discovered = this.host.store.configRepo.getDiscoveredChats()
    const localBotsInChat = bots.filter(
      (otherBot) =>
        otherBot.id !== botId &&
        (Boolean(this.host.store.getGroup(otherBot.id, chatId)) ||
          discovered.has(`${otherBot.id}:${chatId}`)),
    )
    const localBotNameCounts = new Map<string, number>()
    for (const otherBot of localBotsInChat) {
      const otherStatus = statuses.find((s) => s.botId === otherBot.id)
      const names = new Set(
        [otherBot.name.trim(), otherStatus?.name?.trim() || ''].filter(Boolean),
      )
      for (const n of names) {
        localBotNameCounts.set(n, (localBotNameCounts.get(n) ?? 0) + 1)
      }
    }

    const candidates = new Map<string, GroupCollabCandidate>()

    // Feishu bot open_ids are strictly app-scoped: the same local bot has a different
    // open_id in `botId`'s member list vs its own `botStatus.botOpenId`. Deduplicate by
    // canonical bot identity (openId -> localBotId -> larkAppId) while always keeping
    // the current bot's app-scoped openId from `listGroupMembers` as primary.
    const findExistingCandidateKey = (
      query: {
        readonly openId: string
        readonly localBotId?: string
        readonly larkAppId?: string
        readonly matchNames?: readonly string[]
      },
      source: 'member' | 'existing_peer' | 'local_fallback',
    ): string | undefined => {
      if (candidates.has(query.openId)) return query.openId
      if (query.localBotId) {
        for (const [key, cand] of candidates) {
          if (cand.localBotId === query.localBotId) return key
        }
      }
      if (query.larkAppId) {
        for (const [key, cand] of candidates) {
          if (cand.larkAppId === query.larkAppId) return key
        }
      }
      // When `/members/list` fails and falls back to `/members/bots`, Feishu omits `app_id`;
      // safely match an unidentified bot candidate only on a strict 1-to-1 unique name match.
      if (source === 'local_fallback' && query.matchNames && query.matchNames.length > 0) {
        for (const name of query.matchNames) {
          if (localBotNameCounts.get(name) !== 1) continue
          const unidentifiedMatches = [...candidates.entries()].filter(
            ([, cand]) => !cand.localBotId && !cand.larkAppId && cand.name.trim() === name,
          )
          if (unidentifiedMatches.length === 1) {
            return unidentifiedMatches[0]![0]
          }
        }
      }
      return undefined
    }

    const upsertCandidate = (
      raw: {
        readonly openId: string
        readonly name: string
        readonly larkAppId?: string
        readonly localBotId?: string
        readonly avatarUrl?: string
        readonly roleSummary?: string
        readonly matchNames?: readonly string[]
      },
      source: 'member' | 'existing_peer' | 'local_fallback',
    ) => {
      const openId = raw.openId.trim()
      if (!openId) return
      if (selfOpenId && openId === selfOpenId) return
      if (raw.larkAppId && selfAppId && raw.larkAppId.trim() === selfAppId) return
      if (raw.localBotId && raw.localBotId.trim() === botId) return

      const local = findLocalBotByPeer(
        {
          ...(raw.localBotId ? { localBotId: raw.localBotId } : {}),
          openId,
          ...(raw.larkAppId ? { larkAppId: raw.larkAppId } : {}),
        },
        statuses,
        bots,
      )
      if (local?.bot.id === botId) return

      const resolvedLocalBotId = local?.bot.id || raw.localBotId?.trim() || undefined
      const initialAppId = raw.larkAppId?.trim() || local?.bot.larkAppId || undefined
      const matchedKey = findExistingCandidateKey(
        {
          openId,
          ...(resolvedLocalBotId ? { localBotId: resolvedLocalBotId } : {}),
          ...(initialAppId ? { larkAppId: initialAppId } : {}),
          ...(raw.matchNames ? { matchNames: raw.matchNames } : {}),
        },
        source,
      )
      const canonicalOpenId = matchedKey ?? openId
      const prev = matchedKey ? candidates.get(matchedKey) : undefined
      const finalLocalBotId = local?.bot.id || prev?.localBotId || raw.localBotId?.trim() || undefined
      const resolvedAppId = initialAppId || prev?.larkAppId
      const existingPeer = findMatchingPeerEntry(existingPeers, {
        openId: canonicalOpenId,
        ...(finalLocalBotId ? { localBotId: finalLocalBotId } : {}),
        ...(resolvedAppId ? { larkAppId: resolvedAppId } : {}),
      })
      const resolvedAvatar =
        prev?.avatarUrl ||
        raw.avatarUrl?.trim() ||
        local?.status?.avatarUrl ||
        local?.bot.avatarUrl?.trim()
      const defaultRoleSummary =
        existingPeer?.roleSummary?.trim() ||
        (source === 'existing_peer' ? raw.roleSummary?.trim() : '') ||
        prev?.defaultRoleSummary ||
        raw.roleSummary?.trim() ||
        (local ? summarizeBotRole(local.bot) : '') ||
        ''
      const prevHasReadableName = Boolean(prev?.name && prev.name !== prev.openId)
      const resolvedName =
        source === 'member'
          ? raw.name.trim() || local?.bot.name || prev?.name || canonicalOpenId
          : (prevHasReadableName ? prev!.name : '') ||
            raw.name.trim() ||
            local?.bot.name ||
            canonicalOpenId
      const isLocal = Boolean(local || prev?.isLocal)
      const connected = local ? Boolean(local.status?.connected) : prev?.connected

      candidates.set(canonicalOpenId, {
        openId: canonicalOpenId,
        name: resolvedName,
        ...(resolvedAppId ? { larkAppId: resolvedAppId } : {}),
        ...(resolvedAvatar ? { avatarUrl: resolvedAvatar } : {}),
        isLocal,
        ...(finalLocalBotId ? { localBotId: finalLocalBotId } : {}),
        ...(isLocal && connected !== undefined ? { connected } : {}),
        ...(defaultRoleSummary ? { defaultRoleSummary } : {}),
      })
    }

    for (const member of members) {
      if (member.memberType !== 'bot') continue
      upsertCandidate(
        {
          openId: member.openId,
          name: member.name,
          ...(member.larkAppId ? { larkAppId: member.larkAppId } : {}),
          ...(member.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
        },
        'member',
      )
    }

    // Preserve already-saved peers even if transient member discovery omitted them.
    for (const peer of existingPeers) {
      upsertCandidate(
        {
          openId: peer.openId,
          name: peer.name,
          ...(peer.larkAppId ? { larkAppId: peer.larkAppId } : {}),
          ...(peer.localBotId ? { localBotId: peer.localBotId } : {}),
          ...(peer.roleSummary ? { roleSummary: peer.roleSummary } : {}),
        },
        'existing_peer',
      )
    }

    // Include other local WorkMate bots known to be in the same chat as a fallback
    // when member discovery failed or omitted them (never duplicating matched bots).
    for (const otherBot of localBotsInChat) {
      const otherStatus = statuses.find((s) => s.botId === otherBot.id)
      const otherOpenId = otherStatus?.botOpenId?.trim()
      if (!otherOpenId) continue
      const matchNames = [
        ...new Set(
          [otherBot.name.trim(), otherStatus?.name?.trim() || ''].filter(Boolean),
        ),
      ]
      upsertCandidate(
        {
          openId: otherOpenId,
          name: otherBot.name,
          larkAppId: otherBot.larkAppId,
          localBotId: otherBot.id,
          ...(otherStatus?.avatarUrl || otherBot.avatarUrl
            ? { avatarUrl: otherStatus?.avatarUrl || otherBot.avatarUrl }
            : {}),
          roleSummary: summarizeBotRole(otherBot),
          matchNames,
        },
        'local_fallback',
      )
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
    // When this group is managed by a persistent collaboration team, skip per-bot
    // fan-out writes so the team binding remains the single source of truth.
    const teamBinding = this.host.store.getCollabTeamBinding?.(chatId)
    if (teamBinding?.enabled) {
      const boundTeam = this.host.store.getCollabTeam?.(teamBinding.teamId)
      if (boundTeam && boundTeam.members.some((m) => m.botId === sourceBotId)) {
        return []
      }
    }
    const sourceBot = this.host.store.getBot(sourceBotId)
    if (!sourceBot) return []
    const sourceGroup = this.host.store.getGroup(sourceBotId, chatId)
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()

    let sourceOpenId = statuses.find((s) => s.botId === sourceBotId)?.botOpenId?.trim() || ''
    if (!sourceOpenId && typeof this.host.connections.transportFor === 'function') {
      const profile = await withTimeout(
        this.host.connections
          .transportFor(sourceBot)
          ?.fetchBotProfile?.()
          .catch(() => undefined) ?? Promise.resolve(undefined),
        PROFILE_FETCH_TIMEOUT_MS,
      )
      sourceOpenId = profile?.openId?.trim() || ''
    }

    interface SyncParticipant {
      readonly sourceOpenId: string
      readonly isSourceBot: boolean
      readonly entry: CollabPeerEntry
      readonly localBotId?: string
      readonly larkAppId?: string
    }

    const participants: SyncParticipant[] = []
    const hasParticipant = (query: {
      readonly openId?: string
      readonly localBotId?: string
      readonly larkAppId?: string
    }): boolean =>
      participants.some(
        (p) =>
          (query.openId && p.sourceOpenId === query.openId) ||
          (query.localBotId && p.localBotId === query.localBotId) ||
          (query.larkAppId && p.larkAppId === query.larkAppId),
      )

    for (const peer of sourceCollab.peers) {
      const id = peer.openId.trim()
      if (!id) continue
      const local = findLocalBotByPeer(peer, statuses, bots)
      if (local?.bot.id === sourceBotId) continue
      const localBotId = local?.bot.id || peer.localBotId?.trim() || undefined
      const larkAppId = peer.larkAppId?.trim() || local?.bot.larkAppId || undefined
      if (
        hasParticipant({
          openId: id,
          ...(localBotId ? { localBotId } : {}),
          ...(larkAppId ? { larkAppId } : {}),
        })
      ) {
        continue
      }
      participants.push({
        sourceOpenId: id,
        isSourceBot: false,
        entry: {
          ...peer,
          openId: id,
          ...(larkAppId ? { larkAppId } : {}),
          ...(localBotId ? { localBotId } : {}),
        },
        ...(localBotId ? { localBotId } : {}),
        ...(larkAppId ? { larkAppId } : {}),
      })
    }

    if (
      !hasParticipant({
        ...(sourceOpenId ? { openId: sourceOpenId } : {}),
        localBotId: sourceBot.id,
        larkAppId: sourceBot.larkAppId,
      })
    ) {
      participants.push({
        sourceOpenId,
        isSourceBot: true,
        entry: {
          openId: sourceOpenId,
          name: sourceBot.name,
          larkAppId: sourceBot.larkAppId,
          localBotId: sourceBot.id,
          roleSummary: summarizeBotRole(sourceBot),
          allowHandoff: true,
          allowAsk: true,
        },
        localBotId: sourceBot.id,
        larkAppId: sourceBot.larkAppId,
      })
    }

    const rawCoordOpenId = sourceCollab.coordinatorOpenId?.trim() || ''
    const coordParticipant = rawCoordOpenId
      ? (sourceOpenId && rawCoordOpenId === sourceOpenId
          ? participants.find((p) => p.isSourceBot)
          : participants.find((p) => p.sourceOpenId === rawCoordOpenId))
      : undefined

    const syncedBotIds: string[] = []
    const seenTargetBotIds = new Set<string>()
    for (const peer of sourceCollab.peers) {
      const local = findLocalBotByPeer(peer, statuses, bots)
      if (!local || local.bot.id === sourceBotId || seenTargetBotIds.has(local.bot.id)) continue
      seenTargetBotIds.add(local.bot.id)

      const targetBot = local.bot
      let targetOpenId = local.status?.botOpenId?.trim() || ''
      if (!targetOpenId && typeof this.host.connections.transportFor === 'function') {
        const profile = await withTimeout(
          this.host.connections
            .transportFor(targetBot)
            ?.fetchBotProfile?.()
            .catch(() => undefined) ?? Promise.resolve(undefined),
          PROFILE_FETCH_TIMEOUT_MS,
        )
        targetOpenId = profile?.openId?.trim() || ''
      }

      const existingTarget = this.host.store.getGroup(targetBot.id, chatId)
      const existingTargetPeers = existingTarget?.collab?.peers ?? []
      const targetMembers =
        typeof this.host.connections.listGroupMembers === 'function'
          ? (await withTimeout(
              this.host.connections
                .listGroupMembers(targetBot.id, chatId, { includeAvatars: false })
                .catch(() => []),
              PROFILE_FETCH_TIMEOUT_MS,
            )) ?? []
          : []
      const targetBotMembers = targetMembers.filter((m) => m.memberType === 'bot')

      const mirroredPeers: CollabPeerEntry[] = []
      const resolvedOpenIdByParticipant = new Map<SyncParticipant, string>()
      const seenMirroredOpenIds = new Set<string>()

      for (const participant of participants) {
        const isSelfTarget =
          participant.localBotId === targetBot.id ||
          (participant.larkAppId && participant.larkAppId === targetBot.larkAppId) ||
          (targetOpenId && participant.sourceOpenId === targetOpenId)
        if (isSelfTarget) continue

        const resolvedOpenId = resolvePeerOpenIdInTargetApp(
          {
            sourceOpenId: participant.sourceOpenId,
            name: participant.entry.name,
            ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
            ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
          },
          targetBotMembers,
          existingTargetPeers,
        )
        if (!resolvedOpenId || seenMirroredOpenIds.has(resolvedOpenId)) continue
        seenMirroredOpenIds.add(resolvedOpenId)
        resolvedOpenIdByParticipant.set(participant, resolvedOpenId)

        const existingTargetPeer = findMatchingPeerEntry(existingTargetPeers, {
          openId: resolvedOpenId,
          ...(participant.localBotId ? { localBotId: participant.localBotId } : {}),
          ...(participant.larkAppId ? { larkAppId: participant.larkAppId } : {}),
        })
        const preservedRole = existingTargetPeer?.roleSummary?.trim() || ''
        // Preserve target's custom role description for sourceBot (since sourceBot's
        // own peer list does not edit its own roleSummary), while propagating edits
        // for all other peers.
        const roleSummary = participant.isSourceBot
          ? preservedRole || participant.entry.roleSummary.trim()
          : participant.entry.roleSummary.trim() || preservedRole

        mirroredPeers.push({
          ...participant.entry,
          openId: resolvedOpenId,
          roleSummary,
        })
      }

      let mirroredCoordinatorOpenId = ''
      if (rawCoordOpenId) {
        if (
          coordParticipant &&
          (coordParticipant.localBotId === targetBot.id ||
            (coordParticipant.larkAppId && coordParticipant.larkAppId === targetBot.larkAppId))
        ) {
          mirroredCoordinatorOpenId = targetOpenId || rawCoordOpenId
        } else if (coordParticipant) {
          mirroredCoordinatorOpenId =
            resolvedOpenIdByParticipant.get(coordParticipant) || rawCoordOpenId
        } else {
          mirroredCoordinatorOpenId = rawCoordOpenId
        }
      }

      const mirroredCollab: GroupCollabConfig = {
        enabled: sourceCollab.enabled,
        coordinatorOpenId: mirroredCoordinatorOpenId,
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
        .listMessages({
          chatId: msg.chatId,
          threadId: threadRef,
          limit: THREAD_HISTORY_FETCH_LIMIT,
        })
        .catch(() => undefined),
      THREAD_HISTORY_FETCH_TIMEOUT_MS,
    )
    if (!history || history.length === 0) return {}

    const allowedPeerOpenIds = new Set<string>()
    const participantCanonicalKeyById = new Map<string, string>()
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()

    for (const peer of group.collab.peers) {
      const peerOpenId = peer.openId.trim()
      const local = findLocalBotByPeer(peer, statuses, bots)
      const peerAppId = peer.larkAppId?.trim() || local?.bot.larkAppId?.trim() || ''
      const peerLocalBotId = peer.localBotId?.trim() || local?.bot.id || ''
      const canonicalKey = peerLocalBotId
        ? `bot:${peerLocalBotId}`
        : peerAppId
          ? `app:${peerAppId}`
          : peerOpenId
            ? `open:${peerOpenId}`
            : ''
      if (!canonicalKey) continue
      if (peerOpenId) {
        allowedPeerOpenIds.add(peerOpenId)
        participantCanonicalKeyById.set(peerOpenId, canonicalKey)
      }
      if (peerAppId) {
        participantCanonicalKeyById.set(peerAppId, canonicalKey)
      }
    }

    const selfBotOpenId = transport.state?.botOpenId?.trim() || msg.botOpenId?.trim() || ''
    const selfCanonicalKey = `bot:${bot.id}`
    if (selfBotOpenId) {
      participantCanonicalKeyById.set(selfBotOpenId, selfCanonicalKey)
    }
    if (bot.larkAppId.trim()) {
      participantCanonicalKeyById.set(bot.larkAppId.trim(), selfCanonicalKey)
    }

    const remotePriorHops = countPriorPeerCollabHops(history, {
      currentMessageId: msg.messageId,
      ...(msg.senderOpenId ? { currentSenderOpenId: msg.senderOpenId } : {}),
      allowedPeerOpenIds,
      ...(selfBotOpenId ? { selfBotOpenId } : {}),
      participantCanonicalKeyById,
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

    const stagedResult = this.tryStageActiveTurnHandoff({
      ...(scope.canonicalSessionId ? { canonicalSessionId: scope.canonicalSessionId } : {}),
      botId: scope.botId,
      chatId: scope.chatId,
      target,
      pending,
      immediate: input.immediate === true,
    })
    if (stagedResult) {
      return stagedResult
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

  private tryStageActiveTurnHandoff(input: {
    readonly canonicalSessionId?: string
    readonly botId: string
    readonly chatId: string
    readonly target: ResolvedCollabPeer
    readonly pending: PendingPeerHandoff
    readonly immediate: boolean
  }): StageOrDispatchHandoffResult | undefined {
    const { canonicalSessionId, botId, chatId, target, pending, immediate } = input
    if (!canonicalSessionId) return undefined

    const inbound = this.host.getInbound()
    const schedules = this.host.getSchedules?.()
    if (immediate) {
      if (inbound.isSessionInFinalCollabRound(canonicalSessionId)) {
        throw new PeerCollabError(
          'peer_collab_final_round',
          '当前为多智能体协作收尾轮（final_round），禁止继续交棒，请汇总结论并 @发起人 拍板',
          409,
        )
      }
      if (schedules?.isSessionTurnSilenced?.(canonicalSessionId)) {
        throw new PeerCollabError(
          'schedule_turn_silenced',
          '当前定时任务轮次已通过 workmate silence 标记静默，禁止继续交棒',
          409,
        )
      }
      return undefined
    }

    const inboundStaged = inbound.stagePendingHandoff(canonicalSessionId, pending)
    if (inboundStaged.finalRoundBlocked) {
      throw new PeerCollabError(
        'peer_collab_final_round',
        '当前为多智能体协作收尾轮（final_round），禁止继续交棒，请汇总结论并 @发起人 拍板',
        409,
      )
    }
    if (inboundStaged.matched) {
      return {
        staged: true,
        dispatched: false,
        mode: pending.mode,
        botId,
        chatId,
        target: {
          openId: target.openId,
          name: target.name,
          ...(target.localBotId ? { localBotId: target.localBotId } : {}),
        },
        message: `已暂存向「${target.name}」的交棒请求，将在本轮主回复发送后自动投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`,
      }
    }

    const schedStaged = schedules?.stagePendingHandoff?.(canonicalSessionId, {
      botId,
      chatId,
      handoff: pending,
    })
    if (schedStaged?.status === 'rejected') {
      throw new PeerCollabError(schedStaged.code, schedStaged.reason, schedStaged.httpStatus)
    }
    if (schedStaged?.status === 'staged') {
      return {
        staged: true,
        dispatched: false,
        mode: pending.mode,
        botId,
        chatId,
        target: {
          openId: target.openId,
          name: target.name,
          ...(target.localBotId ? { localBotId: target.localBotId } : {}),
        },
        ...(schedStaged.replacedPrevious ? { replacedPrevious: true } : {}),
        message: schedStaged.replacedPrevious
          ? `已替换本轮先前暂存的交棒请求，将在定时任务主卡片发送后自动向「${target.name}」在同话题投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`
          : `已暂存向「${target.name}」的交棒请求，将在定时任务主卡片发送后自动在同话题投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`,
      }
    }

    return undefined
  }

  async dispatchScheduledHandoff(input: ScheduledPeerHandoffDispatchInput): Promise<void> {
    const bot = this.host.store.getBot(input.botId)
    if (!bot) {
      this.host.ctx.logger.warn(
        `[workmate][schedule][bot=${input.botId}] skipped staged peer handoff: bot not found`,
      )
      return
    }
    const transport =
      this.host.connections.getTransport(bot.id) ?? this.host.connections.transportFor(bot)
    const inThread = Boolean(input.replyToMessageId && input.deliveryMode === 'thread')
    const sentMessageId = input.sentReply?.messageId?.trim() || undefined
    const sentThreadId = input.sentReply?.threadId?.trim() || undefined
    const effectiveRootId =
      input.sentReply?.rootId?.trim() || (inThread ? input.replyToMessageId?.trim() : undefined)
    const sentReply: SendLarkReplyResult | undefined =
      sentMessageId || effectiveRootId || sentThreadId
        ? {
            ...(sentMessageId ? { messageId: sentMessageId } : {}),
            ...(effectiveRootId ? { rootId: effectiveRootId } : {}),
            ...(sentThreadId ? { threadId: sentThreadId } : {}),
          }
        : undefined
    const scopeId =
      (inThread ? input.replyToMessageId?.trim() : undefined) ||
      sentMessageId ||
      `schedule:${input.sessionId}`
    const deliveredRouteKey = buildRouteKey(bot.larkAppId, input.chatId, scopeId)
    const selfBotOpenId = transport.state?.botOpenId?.trim() || undefined
    const syntheticSourceMsg: InboundLarkMessage = {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      ...(selfBotOpenId ? { botOpenId: selfBotOpenId } : {}),
      messageId: sentMessageId || effectiveRootId || '',
      chatId: input.chatId,
      chatType: 'group',
      ...(effectiveRootId ? { rootId: effectiveRootId } : {}),
      ...(sentThreadId ? { threadId: sentThreadId } : {}),
      msgType: 'interactive',
      ...(selfBotOpenId ? { senderOpenId: selfBotOpenId } : {}),
      senderType: 'bot',
      text: '',
      rawContent: '{}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    // Only pass delegated schedule identity to co-hosted LocalBus targets; never cross hosts.
    const localDelegatedOrigin =
      input.pending.mode === 'local' && input.originHuman?.unionId?.trim()
        ? input.originHuman
        : undefined

    await this.dispatchStagedHandoff({
      bot,
      transport,
      msg: syntheticSourceMsg,
      decision: { replyMode: 'new-topic' },
      pending: input.pending,
      traceId: createTraceId(),
      sessionId: input.sessionId,
      deliveredRouteKey,
      ...(sentReply ? { sentReply } : {}),
      replyText: input.replyText,
      hopIndex: 0,
      ...(localDelegatedOrigin ? { originHuman: localDelegatedOrigin } : {}),
      suppressThreadHistoryOriginFallback: true,
    })
  }

  async dispatchStagedHandoff(input: PeerHandoffDispatchInput): Promise<void> {
    const { bot, transport, msg, decision, pending, traceId, sessionId, deliveredRouteKey, sentReply } =
      input
    const sentThreadId = sentReply?.threadId?.trim() || undefined
    const sentRootId = sentReply?.rootId?.trim() || undefined
    const sentMessageId = sentReply?.messageId?.trim() || undefined
    const msgRootId = msg.rootId?.trim() || undefined
    const msgThreadId = msg.threadId?.trim() || undefined
    const msgId = msg.messageId?.trim() || undefined
    const rootOrExisting = sentRootId || msgRootId
    const replyInThread = Boolean(
      sentThreadId || msgThreadId || decision.replyMode === 'new-topic',
    )
    const replyToMessageId = rootOrExisting || sentMessageId || msgId
    const threadAnchor =
      sentThreadId ||
      sentRootId ||
      msgRootId ||
      msgThreadId ||
      (replyInThread ? sentMessageId || msgId : undefined) ||
      resolvePeerCollabThreadAnchor(msg)

    if (pending.mode === 'local' && this.localHandoffHandler) {
      const startedMs = Date.now()
      try {
        const res = await this.localHandoffHandler(input)
        if (res.delivered) {
          if (!res.eventRecorded) {
            const canonicalThreadId =
              (sentThreadId?.startsWith('omt_') ? sentThreadId : undefined) ??
              (msgThreadId?.startsWith('omt_') ? msgThreadId : undefined)
            this.host.store.recordPeerCollabEvent({
              kind: 'handoff',
              mode: 'local',
              fromBotId: bot.id,
              ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
              fromSessionId: sessionId,
              ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
              toOpenId: pending.targetOpenId,
              chatId: msg.chatId,
              threadAnchor,
              ...(canonicalThreadId ? { threadId: canonicalThreadId } : {}),
              ...(res.messageId ? { triggerMessageId: res.messageId } : {}),
              traceId,
              hopCount: input.hopIndex,
              status: 'ok',
              durationMs: Date.now() - startedMs,
              summary: pending.summary,
              ...(pending.artifacts.length > 0 ? { artifacts: pending.artifacts } : {}),
            })
          }
          return
        }
      } catch (err) {
        this.host.ctx.logger.warn(
          `[workmate][trace=${traceId}][bot=${bot.id}] local peer handoff failed, falling back to Feishu: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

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

      const sentThreadId = sent.threadId?.trim() || undefined
      const inputAnchor = input.threadAnchor?.trim() || undefined
      if (
        sentThreadId?.startsWith('omt_') &&
        inputAnchor &&
        inputAnchor !== sentThreadId &&
        !inputAnchor.startsWith('omt_')
      ) {
        this.host.store.promoteCollabTaskAnchor?.(chatId, inputAnchor, sentThreadId)
      }
      const effectiveThreadId =
        (sentThreadId?.startsWith('omt_') ? sentThreadId : undefined) ??
        (inputAnchor?.startsWith('omt_') ? inputAnchor : undefined)
      const effectiveThreadAnchor = effectiveThreadId || inputAnchor

      this.host.store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'feishu',
        fromBotId: bot.id,
        ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
        ...(input.sessionId ? { fromSessionId: input.sessionId } : {}),
        ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
        toOpenId: pending.targetOpenId,
        chatId,
        ...(effectiveThreadAnchor ? { threadAnchor: effectiveThreadAnchor } : {}),
        ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
        ...(sent.messageId ? { triggerMessageId: sent.messageId } : {}),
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
        ...(input.sessionId ? { fromSessionId: input.sessionId } : {}),
        ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
        toOpenId: pending.targetOpenId,
        chatId,
        ...(input.threadAnchor ? { threadAnchor: input.threadAnchor } : {}),
        ...(input.threadAnchor?.startsWith('omt_') ? { threadId: input.threadAnchor } : {}),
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
