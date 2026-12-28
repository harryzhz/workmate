import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GROUP_COLLAB_CONFIG,
  countPriorPeerCollabHops,
  findLastHumanSenderInHistory,
  isGroupEnabled,
  type CollabPeerRosterEntry,
  type CollabPeerRosterSnapshot,
  type GroupCollabCandidate,
  type GroupCollabConfig,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkBotTransport,
  type LarkGroupConfig,
} from '@workmate/channel-lark'
import type { AgentToolFacade } from '../agent-tool-facade.js'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import type { ScheduleNotifier } from '../schedule-notifier.js'
import type { LarkBridgeStore } from '../store.js'
import type { CrossHostBackoffCoordinator } from './backoff-coordinator.js'
import {
  dispatchScheduledHandoff as dispatchScheduledHandoffImpl,
  dispatchStagedHandoff as dispatchStagedHandoffImpl,
  stageOrDispatchHandoff as stageOrDispatchHandoffImpl,
  type LocalPeerHandoffHandler,
  type PeerHandoffDispatcherDeps,
  type StageOrDispatchHandoffInput,
  type StageOrDispatchHandoffResult,
} from './collab-handoff-dispatcher.js'
import {
  listGroupCollabCandidates as listGroupCollabCandidatesImpl,
  syncLocalPeerGroupConfigs as syncLocalPeerGroupConfigsImpl,
  type PeerRosterSyncDeps,
} from './collab-roster-sync.js'
import {
  cancelThreadCollabCascade as cancelThreadCollabCascadeImpl,
  listActivePeers as listActivePeersImpl,
  stopSinglePeer as stopSinglePeerImpl,
  type ListActivePeersResult,
  type PeerStopControllerDeps,
} from './collab-stop-controller.js'
import type {
  ListGroupPeersInput,
  ListGroupPeersResult,
  LocalPeerBusPort,
  PeerCollabServicePort,
  ResolvedCollabPeer,
} from './contracts.js'
import {
  PeerCollabError,
  findLocalBotByPeer,
  isPlaceholderLocalOpenId,
  resolveBotOpenIdInViewerMembers,
  summarizeBotRole,
  waitForPeerResult,
  withTimeout,
} from './helpers.js'
import { OriginHumanResolver } from './origin-human-resolver.js'
import type {
  MultiMentionArbitrationResult,
  PeerCollabInboundSnapshot,
  PeerCollabPipelineBridge,
  PeerHandoffDispatchInput,
  PeerStopRequestInput,
  PeerStopResult,
  SchedulePeerCollabBridge,
  ScheduledPeerHandoffDispatchInput,
} from './types.js'

export {
  PeerCollabError,
  type ListGroupPeersResult,
  type LocalPeerBusPort,
  type LocalPeerHandoffHandler,
  type PeerCollabServicePort,
  type ResolvedCollabPeer,
  type StageOrDispatchHandoffInput,
  type StageOrDispatchHandoffResult,
}

const THREAD_HISTORY_FETCH_TIMEOUT_MS = 1_500
const LOCAL_PEER_OPENID_LOOKUP_TIMEOUT_MS = 2_000
const DISABLED_FALLBACK_GROUP_COLLAB: GroupCollabConfig = {
  ...DEFAULT_GROUP_COLLAB_CONFIG,
  enabled: false,
  peers: [],
}

export interface PeerCollabServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly getFacade: () => AgentToolFacade
  readonly getInbound: () => InboundPipeline
  readonly getSchedules?: () => ScheduleNotifier
}

export type CrossHostMultiMentionHandler = (input: {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly group: LarkGroupConfig
  readonly signal?: AbortSignal
}) => Promise<MultiMentionArbitrationResult>

interface ScopedCollabTarget {
  readonly canonicalSessionId?: string
  readonly botId: string
  readonly chatId: string
  readonly replyToMessageId?: string
  readonly replyInThread?: boolean
  readonly threadId?: string
  readonly rootId?: string
  readonly routeKey?: string
}

function buildScopedTargetResult(
  canonicalSessionId: string | undefined,
  botId: string,
  chatId: string,
  ctxInfo: {
    readonly replyToMessageId?: string
    readonly replyInThread?: boolean
    readonly threadId?: string
    readonly rootId?: string
    readonly routeKey?: string
  },
): ScopedCollabTarget {
  return {
    ...(canonicalSessionId ? { canonicalSessionId } : {}),
    botId,
    chatId,
    ...(ctxInfo.replyToMessageId ? { replyToMessageId: ctxInfo.replyToMessageId } : {}),
    ...(ctxInfo.replyInThread !== undefined ? { replyInThread: ctxInfo.replyInThread } : {}),
    ...(ctxInfo.threadId ? { threadId: ctxInfo.threadId } : {}),
    ...(ctxInfo.rootId ? { rootId: ctxInfo.rootId } : {}),
    ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
  }
}

function buildInboundParticipantKeyMaps(
  bot: LarkBotConfig,
  selfBotOpenId: string,
  collab: GroupCollabConfig,
  statuses: readonly LarkBotStatus[],
  bots: readonly LarkBotConfig[],
): {
  readonly allowedPeerOpenIds: Set<string>
  readonly participantCanonicalKeyById: Map<string, string>
} {
  const allowedPeerOpenIds = new Set<string>()
  const participantCanonicalKeyById = new Map<string, string>()

  for (const peer of collab.peers) {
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

  const selfCanonicalKey = `bot:${bot.id}`
  if (selfBotOpenId) {
    participantCanonicalKeyById.set(selfBotOpenId, selfCanonicalKey)
  }
  if (bot.larkAppId.trim()) {
    participantCanonicalKeyById.set(bot.larkAppId.trim(), selfCanonicalKey)
  }

  return { allowedPeerOpenIds, participantCanonicalKeyById }
}

export class PeerCollabService
  implements PeerCollabPipelineBridge, SchedulePeerCollabBridge, PeerCollabServicePort
{
  private localHandoffHandler?: LocalPeerHandoffHandler
  private localBus?: LocalPeerBusPort
  private crossHostMultiMentionHandler?: CrossHostMultiMentionHandler
  private crossHostBotMessageObserver?: (msg: InboundLarkMessage) => void
  private readonly originHumanResolver: OriginHumanResolver
  private readonly rosterSyncDeps: PeerRosterSyncDeps
  private readonly stopControllerDeps: PeerStopControllerDeps
  private readonly handoffDispatcherDeps: PeerHandoffDispatcherDeps
  private readonly inflightLocalPeerLookups = new Map<
    string,
    Promise<Readonly<Record<string, string>>>
  >()

  constructor(private readonly host: PeerCollabServiceHost) {
    this.originHumanResolver = new OriginHumanResolver(host.store, host.connections)
    this.rosterSyncDeps = {
      store: host.store,
      connections: host.connections,
    }
    this.stopControllerDeps = {
      store: host.store,
      connections: host.connections,
      getInbound: host.getInbound,
      originHumanResolver: this.originHumanResolver,
      getLocalBus: () => this.localBus,
      resolveScopedTarget: (input) => this.resolveScopedTarget(input),
      listGroupPeers: (input) => this.listGroupPeers(input),
    }
    this.handoffDispatcherDeps = {
      ctx: host.ctx,
      store: host.store,
      connections: host.connections,
      getInbound: host.getInbound,
      ...(host.getSchedules ? { getSchedules: host.getSchedules } : {}),
      getLocalHandoffHandler: () => this.localHandoffHandler,
      resolveScopedTarget: (input) => this.resolveScopedTarget(input),
      listGroupPeers: (input) => this.listGroupPeers(input),
      dispatchStagedHandoff: (input) => this.dispatchStagedHandoff(input),
      ensureLocalPeerOpenIds: (viewerBotId, chatId) =>
        this.ensureLocalPeerOpenIds(viewerBotId, chatId),
    }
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

  async cancelThreadCollabCascade(input: {
    readonly excludeBotId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly replyToMessageId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
  }): Promise<number> {
    return await cancelThreadCollabCascadeImpl(this.stopControllerDeps, input)
  }

  listActivePeers(input: ListGroupPeersInput): ListActivePeersResult {
    return listActivePeersImpl(this.stopControllerDeps, input)
  }

  /**
   * Precisely stops a single collaborating peer agent (or a single in-flight
   * `peer ask` delegation by `askId`) without interrupting the caller or other
   * parallel peers in the same chat/thread.
   */
  async stopSinglePeer(input: PeerStopRequestInput): Promise<PeerStopResult> {
    return await stopSinglePeerImpl(this.stopControllerDeps, input)
  }

  private resolveScopedTarget(input: ListGroupPeersInput): ScopedCollabTarget {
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
        return buildScopedTargetResult(
          identity.canonicalSessionId,
          selected.botId,
          selected.chatId,
          ctxInfo,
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
      return buildScopedTargetResult(
        identity.canonicalSessionId,
        ctxInfo.botId,
        ctxInfo.chatId,
        ctxInfo,
      )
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
    return buildScopedTargetResult(identity.canonicalSessionId, botId, chatId, ctxInfo)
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
    readonly teamManaged: boolean
  } {
    const { store } = this.host
    const resolved = store.resolveEffectiveGroupWithInspection?.(botId, chatId)
    const group = resolved
      ? resolved.group
      : typeof store.getEffectiveGroup === 'function'
        ? store.getEffectiveGroup(botId, chatId)
        : store.getGroup(botId, chatId)
    const collab = group?.collab ?? DISABLED_FALLBACK_GROUP_COLLAB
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

    return { collab, peers, teamManaged: resolved?.inspection.managed === true }
  }

  private canReceiveTeamMention(peer: ResolvedCollabPeer, chatId: string): boolean {
    if (!peer.localBotId || !peer.connected) return false
    const bot = this.host.store.getBot(peer.localBotId)
    return Boolean(bot?.enabled && isGroupEnabled(bot, this.host.store.getGroup(bot.id, chatId)))
  }

  private connectedFeishuName(botId: string, appId: string | undefined): string | undefined {
    const state = this.host.connections.getTransport(botId)?.state
    if (!state?.connected || state.botId !== botId || state.larkAppId !== appId) return undefined
    return state.remoteBotName?.trim() || undefined
  }

  resolvePromptCollabRoster(input: {
    readonly botId: string
    readonly chatId: string
    readonly selfBotOpenId?: string
  }): CollabPeerRosterSnapshot | undefined {
    const { collab, peers, teamManaged } = this.resolveGroupPeersSnapshot(input.botId, input.chatId)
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
    const isSelfCoordinator = Boolean(
      coordOpenId &&
        ((selfOpenId && coordOpenId === selfOpenId) || coordOpenId === `local:${input.botId}`),
    )
    const coordPeer = filteredPeers.find(
      (peer) => !isSelfCoordinator && peer.openId === coordOpenId &&
        (!teamManaged || this.canReceiveTeamMention(peer, input.chatId)),
    )
    const rosterEntries: CollabPeerRosterEntry[] = filteredPeers.map((p) => ({
      name: p.name,
      openId: p.openId,
      ...(p.localBotId ? { localBotId: p.localBotId } : {}),
      ...(p.roleSummary ? { roleSummary: p.roleSummary } : {}),
      mode: p.mode,
      allowHandoff: p.allowHandoff,
      allowAsk: p.allowAsk,
      ...(p === coordPeer ? { isCoordinator: true } : {}),
    }))

    return {
      peers: rosterEntries,
      teamManaged,
      ...(teamManaged
        ? {
            selfFeishuName: this.connectedFeishuName(input.botId, selfAppId),
            coordinatorFeishuName: coordPeer?.localBotId
              ? this.connectedFeishuName(coordPeer.localBotId, coordPeer.larkAppId)
              : undefined,
          }
        : {}),
      selfRole: isSelfCoordinator ? 'coordinator' : 'member',
      ...(coordPeer ? { coordinatorName: coordPeer.name } : {}),
      maxHops: collab.maxHops,
    }
  }

  listGroupPeers(input: ListGroupPeersInput): ListGroupPeersResult {
    const scope = this.resolveScopedTarget(input)
    const { collab, peers } = this.resolveGroupPeersSnapshot(scope.botId, scope.chatId)

    return {
      botId: scope.botId,
      chatId: scope.chatId,
      enabled: Boolean(collab.enabled && peers.length > 0),
      maxHops: collab.maxHops,
      ...(collab.coordinatorOpenId ? { coordinatorOpenId: collab.coordinatorOpenId } : {}),
      multiMentionWaitSec: collab.multiMentionWaitSec,
      peers,
    }
  }

  async ensureLocalPeerOpenIds(
    viewerBotId: string,
    chatId: string,
  ): Promise<Readonly<Record<string, string>>> {
    const cleanViewerId = viewerBotId.trim()
    const cleanChatId = chatId.trim()
    if (!cleanViewerId || !cleanChatId) return {}

    const key = `${cleanViewerId}:${cleanChatId}`
    const inflight = this.inflightLocalPeerLookups.get(key)
    if (inflight) return await inflight

    const task = this.resolveAndCacheLocalPeerOpenIds(cleanViewerId, cleanChatId).finally(() => {
      this.inflightLocalPeerLookups.delete(key)
    })
    this.inflightLocalPeerLookups.set(key, task)
    return await task
  }

  async refreshLocalPeerOpenIdsForChats(chatIds: readonly string[]): Promise<void> {
    const uniqueChats = new Set(chatIds.map((id) => id.trim()).filter(Boolean))
    if (uniqueChats.size === 0) return
    const enabledBots = this.host.store.listBots().filter((b) => b.enabled)
    if (enabledBots.length < 2) return

    for (const chatId of uniqueChats) {
      for (const bot of enabledBots) {
        if (!this.host.store.isBotInChat(bot.id, chatId)) continue
        const resolved = this.host.store.resolveEffectiveGroupWithInspection?.(bot.id, chatId)
        if (!resolved || resolved.inspection.managed || !resolved.inspection.collabEnabled) continue
        const hasPlaceholder = Boolean(
          resolved.group?.collab?.peers.some(
            (p) => p.localBotId && isPlaceholderLocalOpenId(p.openId),
          ),
        )
        if (!hasPlaceholder) continue
        try {
          await this.ensureLocalPeerOpenIds(bot.id, chatId)
        } catch {
          // Non-fatal background cache warmup; never disrupt chat sync.
        }
      }
    }
  }

  private async resolveAndCacheLocalPeerOpenIds(
    viewerBotId: string,
    chatId: string,
  ): Promise<Readonly<Record<string, string>>> {
    const prevCache = this.host.store.getLocalPeerOpenIds?.(viewerBotId, chatId) ?? {}
    const viewerBot = this.host.store.getBot(viewerBotId)
    if (!viewerBot || !viewerBot.enabled) return prevCache

    const allBots = this.host.store.listBots()
    const botsById = new Map(allBots.map((b) => [b.id, b]))
    const effective = this.host.store.getEffectiveGroup?.(viewerBotId, chatId)
    const rawGroup = this.host.store.getGroup(viewerBotId, chatId)
    const targetIds = new Set<string>()
    for (const peer of effective?.collab?.peers ?? []) {
      const id = peer.localBotId?.trim()
      if (id && id !== viewerBotId) targetIds.add(id)
    }
    if (typeof this.host.store.listAutoLocalPeersInChat === 'function') {
      for (const lp of this.host.store.listAutoLocalPeersInChat(viewerBotId, chatId)) {
        if (lp.id && lp.id !== viewerBotId) targetIds.add(lp.id)
      }
    }
    if (targetIds.size === 0) return prevCache

    const viewerStatus = this.host.connections
      .listBotStatuses?.()
      .find((s) => s.botId === viewerBotId)
    const canQueryLive =
      typeof this.host.connections.listGroupMembers === 'function' &&
      (viewerStatus === undefined || viewerStatus.connected)

    let viewerBotMembers: readonly import('@workmate/channel-lark').LarkChatMember[] = []
    if (canQueryLive) {
      const fetched =
        (await withTimeout(
          this.host.connections
            .listGroupMembers(viewerBotId, chatId, { includeAvatars: false })
            // Degrade cleanly to existing peers / cached open_ids when member lookup fails transiently.
            .catch(() => []),
          LOCAL_PEER_OPENID_LOOKUP_TIMEOUT_MS,
        )) ?? []
      viewerBotMembers = fetched.filter((m) => m.memberType === 'bot')
    }

    const viewerExistingPeers = rawGroup?.collab?.peers ?? []
    const resolvedMap: Record<string, string> = {}
    for (const targetId of targetIds) {
      const targetBot = botsById.get(targetId)
      if (!targetBot) continue
      const openId = resolveBotOpenIdInViewerMembers({
        target: targetBot,
        viewerBotMembers,
        viewerExistingPeers,
        ...(prevCache[targetId] ? { previousCachedOpenId: prevCache[targetId] } : {}),
      })
      if (openId && !isPlaceholderLocalOpenId(openId)) {
        resolvedMap[targetId] = openId
      }
    }

    if (Object.keys(resolvedMap).length > 0 && typeof this.host.store.mergeLocalPeerOpenIds === 'function') {
      return this.host.store.mergeLocalPeerOpenIds(viewerBotId, chatId, resolvedMap) ?? resolvedMap
    }
    return prevCache
  }

  async listGroupCollabCandidates(botId: string, chatId: string): Promise<GroupCollabCandidate[]> {
    return await listGroupCollabCandidatesImpl(this.rosterSyncDeps, botId, chatId)
  }

  async syncLocalPeerGroupConfigs(
    sourceBotId: string,
    chatId: string,
    sourceCollab: GroupCollabConfig,
  ): Promise<string[]> {
    return await syncLocalPeerGroupConfigsImpl(
      this.rosterSyncDeps,
      sourceBotId,
      chatId,
      sourceCollab,
    )
  }

  async resolveInboundCollabSnapshot(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
    signal?: AbortSignal,
  ): Promise<PeerCollabInboundSnapshot> {
    if (!group.collab?.enabled) return {}
    const threadRef = msg.threadId?.trim() || msg.rootId?.trim()
    if (!threadRef) return {}
    const controller = new AbortController()
    const pageSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      const snapshot = await waitForPeerResult(
        this.readPeerHistory(bot, transport, msg, group.collab, threadRef, pageSignal),
        { timeoutMs: THREAD_HISTORY_FETCH_TIMEOUT_MS, signal },
      )
      return snapshot ?? { historyIncomplete: true }
    } catch (error) {
      this.host.ctx.logger.warn(
        'Peer history read failed (%s)',
        error instanceof Error ? error.name : 'unknown',
      )
      return { historyIncomplete: true }
    } finally {
      // The SDK cannot abort an in-flight request. Do not start another page after timeout or cancellation.
      controller.abort()
    }
  }

  private async readPeerHistory(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    collab: GroupCollabConfig,
    threadRef: string,
    signal: AbortSignal,
  ): Promise<PeerCollabInboundSnapshot> {
    const selfBotOpenId = transport.state?.botOpenId?.trim() || msg.botOpenId?.trim() || ''
    const participants = buildInboundParticipantKeyMaps(
      bot,
      selfBotOpenId,
      collab,
      this.host.connections.listBotStatuses(),
      this.host.store.listBots(),
    )
    const history = []
    for await (const page of transport.listPeerCollabHistoryPages({
      chatId: msg.chatId,
      threadId: threadRef,
      signal,
    })) {
      // Recount across the page boundary so a split speaker turn still counts once.
      history.unshift(...page.messages)
      const remotePriorHops = countPriorPeerCollabHops(history, {
        currentMessageId: msg.messageId,
        currentSenderOpenId: msg.senderOpenId,
        selfBotOpenId,
        ...participants,
      })
      if (remotePriorHops >= collab.maxHops) return { remotePriorHops }
      if (page.complete && history.length > 0) {
        const originHuman = findLastHumanSenderInHistory(history)
        return { remotePriorHops, ...(originHuman ? { originHuman } : {}) }
      }
    }
    return { historyIncomplete: true }
  }

  async stageOrDispatchHandoff(
    input: StageOrDispatchHandoffInput,
  ): Promise<StageOrDispatchHandoffResult> {
    return await stageOrDispatchHandoffImpl(this.handoffDispatcherDeps, input)
  }

  async dispatchScheduledHandoff(input: ScheduledPeerHandoffDispatchInput): Promise<void> {
    await dispatchScheduledHandoffImpl(this.handoffDispatcherDeps, input)
  }

  async dispatchStagedHandoff(input: PeerHandoffDispatchInput): Promise<void> {
    await dispatchStagedHandoffImpl(this.handoffDispatcherDeps, input)
  }
}
