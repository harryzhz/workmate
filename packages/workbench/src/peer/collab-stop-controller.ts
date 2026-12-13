import type { LarkBotConfig } from '@workmate/channel-lark'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import type { LarkBridgeStore } from '../store.js'
import type {
  ListGroupPeersInput,
  ListGroupPeersResult,
  LocalPeerBusPort,
  ResolvedCollabPeer,
} from './contracts.js'
import { PeerCollabError, resolveTargetCollabPeer } from './helpers.js'
import type { OriginHumanResolver } from './origin-human-resolver.js'
import type {
  ActivePeerAskSummary,
  PeerStopRequestInput,
  PeerStopResult,
  PeerStopScope,
} from './types.js'

export interface ScopedStopTarget {
  readonly canonicalSessionId?: string
  readonly botId: string
  readonly chatId: string
  readonly replyToMessageId?: string
  readonly threadId?: string
  readonly rootId?: string
}

export interface ActiveCollabTurnSummary {
  readonly turnId: string
  readonly botId: string
  readonly botName: string
  readonly routeKey: string
  readonly trigger: string
  readonly elapsedMs: number
  readonly sessionId?: string
}

export interface ListActivePeersResult {
  readonly botId: string
  readonly chatId: string
  readonly enabled: boolean
  readonly activeAsks: readonly ActivePeerAskSummary[]
  readonly activeTurns: readonly ActiveCollabTurnSummary[]
}

export interface PeerStopControllerDeps {
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly getInbound: () => InboundPipeline
  readonly originHumanResolver: OriginHumanResolver
  readonly getLocalBus: () => LocalPeerBusPort | undefined
  readonly resolveScopedTarget: (input: ListGroupPeersInput) => ScopedStopTarget
  readonly listGroupPeers: (input: ListGroupPeersInput) => ListGroupPeersResult
}

interface ResolvedStopPeerTarget {
  readonly targetBotId?: string
  readonly targetOpenId?: string
  readonly targetName: string
}

export async function cancelThreadCollabCascade(
  deps: PeerStopControllerDeps,
  input: {
    readonly excludeBotId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly replyToMessageId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
  },
): Promise<number> {
  const anchors = [input.rootId, input.threadId, input.replyToMessageId]
    .map((v) => v?.trim() ?? '')
    .filter(Boolean)
  let total = deps.getLocalBus()?.cancelThreadAsks(input.chatId, anchors) ?? 0
  const inbound = deps.getInbound()
  if (typeof inbound.cancelThreadForBot !== 'function') return total

  for (const otherBot of deps.store.listBots()) {
    if (otherBot.id === input.excludeBotId) continue
    const otherGroup =
      typeof deps.store.getEffectiveGroup === 'function'
        ? deps.store.getEffectiveGroup(otherBot.id, input.chatId)
        : deps.store.getGroup(otherBot.id, input.chatId)
    if (!otherGroup?.collab?.enabled) continue
    const mappedSenderOpenId = deps.originHumanResolver.resolveTargetBotSenderOpenId(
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
  return total
}

export function listActivePeers(
  deps: PeerStopControllerDeps,
  input: ListGroupPeersInput,
): ListActivePeersResult {
  const listed = deps.listGroupPeers(input)
  const nowMs = Date.now()
  const inbound = deps.getInbound()
  const allowedLocalBotIds = new Set<string>([listed.botId])
  const botNameById = new Map<string, string>()
  const selfBot = deps.store.getBot(listed.botId)
  if (selfBot) botNameById.set(selfBot.id, selfBot.name)
  for (const peer of listed.peers) {
    if (peer.localBotId) {
      allowedLocalBotIds.add(peer.localBotId)
      botNameById.set(peer.localBotId, peer.name)
    }
  }

  const activeAsks = deps.getLocalBus()?.listActiveAsks({ chatId: listed.chatId, nowMs }) ?? []
  const activeTurns = (inbound.listActiveTurnSummaries?.(nowMs) ?? [])
    .filter((t) => t.chatId === listed.chatId && allowedLocalBotIds.has(t.botId))
    .map((t) => ({
      turnId: t.id,
      botId: t.botId,
      botName: botNameById.get(t.botId) ?? deps.store.getBot(t.botId)?.name ?? t.botId,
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

function parseStopTargetQuery(input: PeerStopRequestInput): {
  readonly inferredAskId: string
  readonly targetQuery: string
} {
  const rawTo = input.to?.trim() || ''
  const inferredAskId = input.askId?.trim() || (/^ask_[a-z0-9-]+$/i.test(rawTo) ? rawTo : '')
  const targetQuery = inferredAskId && !input.askId?.trim() ? '' : rawTo
  if (!inferredAskId && !targetQuery) {
    throw new PeerCollabError(
      'missing_target',
      '请指定要精准停止的单个伙伴名称/botId/openId（--to）或后台问询 ID（--ask-id）',
      400,
    )
  }
  return { inferredAskId, targetQuery }
}

function extractThreadAnchorInfo(
  input: PeerStopRequestInput,
  scopeInfo: ScopedStopTarget,
): { readonly threadAnchors: string[]; readonly threadAnchor?: string } {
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
  return {
    threadAnchors,
    ...(threadAnchor ? { threadAnchor } : {}),
  }
}

function formatCancelSummaryParts(cancelledAsks: number, cancelledTurns: number): string[] {
  const parts: string[] = []
  if (cancelledAsks > 0) parts.push(`${cancelledAsks} 个后台问询`)
  if (cancelledTurns > 0) parts.push(`${cancelledTurns} 个执行轮次`)
  return parts
}

function recordPeerStopEvent(
  store: LarkBridgeStore,
  params: {
    readonly scopeInfo: ScopedStopTarget
    readonly selfOpenId?: string
    readonly targetBotId?: string
    readonly targetOpenId?: string
    readonly threadAnchor?: string
    readonly summary: string
  },
): void {
  store.recordPeerCollabEvent?.({
    kind: 'cancel',
    mode: 'local',
    fromBotId: params.scopeInfo.botId,
    ...(params.selfOpenId ? { fromOpenId: params.selfOpenId } : {}),
    ...(params.scopeInfo.canonicalSessionId
      ? { fromSessionId: params.scopeInfo.canonicalSessionId }
      : {}),
    ...(params.targetBotId ? { toBotId: params.targetBotId } : {}),
    ...(params.targetOpenId ? { toOpenId: params.targetOpenId } : {}),
    chatId: params.scopeInfo.chatId,
    ...(params.threadAnchor ? { threadAnchor: params.threadAnchor } : {}),
    ...(params.threadAnchor?.startsWith('omt_') ? { threadId: params.threadAnchor } : {}),
    status: 'cancelled',
    summary: params.summary,
  })
}

function stopAskById(
  deps: PeerStopControllerDeps,
  params: {
    readonly scopeInfo: ScopedStopTarget
    readonly askId: string
    readonly selfOpenId?: string
    readonly threadAnchor?: string
  },
): PeerStopResult {
  const localBus = deps.getLocalBus()
  if (!localBus) {
    throw new PeerCollabError('peer_stop_unavailable', '同机协作总线未就绪，无法停止后台问询', 503)
  }
  const askCancel = localBus.cancelTargetPeerAsks({
    chatId: params.scopeInfo.chatId,
    askId: params.askId,
    reason: `精准停止后台委派 ${params.askId}`,
  })
  const targetMeta = askCancel.matchedTargets[0]
  const targetName = targetMeta?.botName || params.askId
  const stopped = askCancel.cancelledCount > 0
  if (stopped) {
    recordPeerStopEvent(deps.store, {
      scopeInfo: params.scopeInfo,
      ...(params.selfOpenId ? { selfOpenId: params.selfOpenId } : {}),
      ...(targetMeta?.botId ? { targetBotId: targetMeta.botId } : {}),
      ...(targetMeta?.openId ? { targetOpenId: targetMeta.openId } : {}),
      ...(params.threadAnchor ? { threadAnchor: params.threadAnchor } : {}),
      summary: `精准停止后台问询 ${params.askId}（目标：${targetName}）`,
    })
  }
  return {
    stopped,
    botId: params.scopeInfo.botId,
    chatId: params.scopeInfo.chatId,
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
      ? `已精准停止「${targetName}」的后台问询（${params.askId}），其他伙伴不受影响。`
      : `未找到运行中的后台问询 "${params.askId}"（可能已结束或不属于当前群聊）。`,
  }
}

function resolveStopPeerTarget(
  listedPeers: readonly ResolvedCollabPeer[],
  selfBot: LarkBotConfig | undefined,
  selfOpenId: string | undefined,
  scopeBotId: string,
  targetQuery: string,
): ResolvedStopPeerTarget {
  const cleanQuery = targetQuery.replace(/^@/, '')
  const queryLower = cleanQuery.toLowerCase()
  const isSelfTarget =
    Boolean(selfBot) &&
    (cleanQuery === scopeBotId ||
      (selfOpenId && cleanQuery === selfOpenId) ||
      queryLower === selfBot!.name.trim().toLowerCase() ||
      cleanQuery === selfBot!.larkAppId)

  if (isSelfTarget && selfBot) {
    return {
      targetBotId: selfBot.id,
      ...(selfOpenId ? { targetOpenId: selfOpenId } : {}),
      targetName: selfBot.name,
    }
  }

  const peer = resolveTargetCollabPeer(listedPeers, cleanQuery)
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
  return {
    targetBotId: peer.localBotId,
    targetOpenId: peer.openId,
    targetName: peer.name,
  }
}

async function cancelPeerAsksAndTurns(
  deps: PeerStopControllerDeps,
  params: {
    readonly input: PeerStopRequestInput
    readonly scopeInfo: ScopedStopTarget
    readonly effectiveScope: PeerStopScope
    readonly inferredAskId: string
    readonly threadAnchors: readonly string[]
    readonly target: ResolvedStopPeerTarget
  },
): Promise<{
  readonly cancelledAsks: number
  readonly cancelledAskIds: readonly string[]
  readonly cancelledTurns: number
}> {
  const { input, scopeInfo, effectiveScope, inferredAskId, threadAnchors, target } = params
  const localBus = deps.getLocalBus()
  let cancelledAsks = 0
  let cancelledAskIds: readonly string[] = []
  if ((effectiveScope === 'all' || effectiveScope === 'ask') && localBus) {
    const askCancel = localBus.cancelTargetPeerAsks({
      chatId: scopeInfo.chatId,
      ...(inferredAskId ? { askId: inferredAskId } : {}),
      ...(target.targetBotId ? { targetBotId: target.targetBotId } : {}),
      ...(target.targetOpenId ? { targetOpenId: target.targetOpenId } : {}),
      ...(threadAnchors.length > 0 ? { threadAnchors } : {}),
      reason: `精准停止单个协作伙伴「${target.targetName}」`,
    })
    cancelledAsks = askCancel.cancelledCount
    cancelledAskIds = askCancel.cancelledAskIds
  }

  let cancelledTurns = 0
  if ((effectiveScope === 'all' || effectiveScope === 'turn') && target.targetBotId) {
    const inbound = deps.getInbound()
    if (typeof inbound.cancelThreadForBot === 'function') {
      const mappedSenderOpenId = deps.originHumanResolver.resolveTargetBotSenderOpenId(
        scopeInfo.botId,
        target.targetBotId,
        input.senderOpenId,
        input.senderUnionId,
      )
      const targetThreadId = input.threadId || scopeInfo.threadId
      const targetRootId = input.rootId || scopeInfo.rootId || scopeInfo.replyToMessageId
      cancelledTurns = await inbound.cancelThreadForBot({
        botId: target.targetBotId,
        chatId: scopeInfo.chatId,
        ...(targetThreadId ? { threadId: targetThreadId } : {}),
        ...(targetRootId ? { rootId: targetRootId } : {}),
        ...(mappedSenderOpenId ? { senderOpenId: mappedSenderOpenId } : {}),
      })
    }
  }

  return { cancelledAsks, cancelledAskIds, cancelledTurns }
}

function resolveAuthorizedStopScope(
  deps: PeerStopControllerDeps,
  input: PeerStopRequestInput,
): { readonly scopeInfo: ScopedStopTarget; readonly listed: ListGroupPeersResult } {
  const scopeInfo = deps.resolveScopedTarget({
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
    ...(input.botId ? { botId: input.botId } : {}),
    ...(input.chatId ? { chatId: input.chatId } : {}),
    ...(input.enforceCliScope ? { enforceCliScope: true } : {}),
  })
  const listed = deps.listGroupPeers({ botId: scopeInfo.botId, chatId: scopeInfo.chatId })
  if (!listed.enabled) {
    throw new PeerCollabError(
      'collab_disabled',
      '当前群聊未开启多智能体协作（可在群配置「实验性 → 多智能体协作」中启用）',
      403,
    )
  }
  return { scopeInfo, listed }
}

/**
 * Precisely stops a single collaborating peer agent (or a single in-flight
 * `peer ask` delegation by `askId`) without interrupting the caller or other
 * parallel peers in the same chat/thread.
 */
export async function stopSinglePeer(
  deps: PeerStopControllerDeps,
  input: PeerStopRequestInput,
): Promise<PeerStopResult> {
  const { scopeInfo, listed } = resolveAuthorizedStopScope(deps, input)
  const { inferredAskId, targetQuery } = parseStopTargetQuery(input)
  const effectiveScope: PeerStopScope =
    input.scope ?? (inferredAskId && !targetQuery ? 'ask' : 'all')
  const { threadAnchors, threadAnchor } = extractThreadAnchorInfo(input, scopeInfo)
  const selfBot = deps.store.getBot(scopeInfo.botId)
  const selfOpenId =
    deps.connections.getTransport(scopeInfo.botId)?.state?.botOpenId?.trim() || undefined

  if (inferredAskId && !targetQuery) {
    return stopAskById(deps, {
      scopeInfo,
      askId: inferredAskId,
      ...(selfOpenId ? { selfOpenId } : {}),
      ...(threadAnchor ? { threadAnchor } : {}),
    })
  }

  const target = resolveStopPeerTarget(
    listed.peers,
    selfBot,
    selfOpenId,
    scopeInfo.botId,
    targetQuery,
  )
  const { cancelledAsks, cancelledAskIds, cancelledTurns } = await cancelPeerAsksAndTurns(deps, {
    input,
    scopeInfo,
    effectiveScope,
    inferredAskId,
    threadAnchors,
    target,
  })

  const stopped = cancelledAsks > 0 || cancelledTurns > 0
  const detailParts = formatCancelSummaryParts(cancelledAsks, cancelledTurns)
  if (stopped) {
    recordPeerStopEvent(deps.store, {
      scopeInfo,
      ...(selfOpenId ? { selfOpenId } : {}),
      ...(target.targetBotId ? { targetBotId: target.targetBotId } : {}),
      ...(target.targetOpenId ? { targetOpenId: target.targetOpenId } : {}),
      ...(threadAnchor ? { threadAnchor } : {}),
      summary: `精准停止「${target.targetName}」（取消 ${detailParts.join('、')}）`,
    })
  }

  return {
    stopped,
    botId: scopeInfo.botId,
    chatId: scopeInfo.chatId,
    scope: effectiveScope,
    target: {
      ...(target.targetBotId ? { botId: target.targetBotId } : {}),
      ...(target.targetOpenId ? { openId: target.targetOpenId } : {}),
      name: target.targetName,
    },
    cancelledAsks,
    cancelledAskIds,
    cancelledTurns,
    message: stopped
      ? `已精准停止「${target.targetName}」（取消 ${detailParts.join('、')}），其他伙伴不受影响。`
      : `「${target.targetName}」当前没有运行中的任务。`,
  }
}
