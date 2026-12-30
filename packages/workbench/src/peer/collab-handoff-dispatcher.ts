import type { Context } from '@deepseek-ai/cordis'
import {
  PEER_COLLAB_FINAL_ROUND_GUIDANCE,
  buildRouteKey,
  formatFeishuHandoffMessageText,
  resolvePeerCollabThreadAnchor,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type PeerArtifactRef,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import { createTraceId } from '../inbound/turn-state-registry.js'
import { confirmedReplyId } from '../inbound/confirmed-reply.js'
import type { ScheduleNotifier } from '../schedule-notifier.js'
import type { LarkBridgeStore } from '../store.js'
import type {
  ListGroupPeersInput,
  ListGroupPeersResult,
  ResolvedCollabPeer,
} from './contracts.js'
import {
  MAX_PEER_ARTIFACTS,
  PeerCollabError,
  handoffFailure,
  isPlaceholderLocalOpenId,
  normalizePeerArtifacts,
  resolveTargetCollabPeer,
} from './helpers.js'
import type {
  PeerHandoffDispatchInput,
  PendingPeerHandoff,
  PendingPeerHandoffFile,
  ScheduledPeerHandoffDispatchInput,
} from './types.js'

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
) => Promise<{
  readonly delivered: boolean
  readonly messageId?: string
  readonly eventRecorded?: boolean
}>

export interface ScopedHandoffTarget {
  readonly canonicalSessionId?: string
  readonly botId: string
  readonly chatId: string
  readonly replyToMessageId?: string
  readonly replyInThread?: boolean
  readonly threadId?: string
  readonly routeKey?: string
}

export interface PeerHandoffDispatcherDeps {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly getInbound: () => InboundPipeline
  readonly getSchedules?: () => ScheduleNotifier
  readonly getLocalHandoffHandler: () => LocalPeerHandoffHandler | undefined
  readonly resolveScopedTarget: (input: ListGroupPeersInput) => ScopedHandoffTarget
  readonly listGroupPeers: (input: ListGroupPeersInput) => ListGroupPeersResult
  readonly dispatchStagedHandoff: (input: PeerHandoffDispatchInput) => Promise<void>
  readonly ensureLocalPeerOpenIds?: (
    viewerBotId: string,
    chatId: string,
  ) => Promise<Readonly<Record<string, string>>>
}

interface FeishuHandoffInput {
  readonly sourceIds?: readonly string[]
  readonly sourceAtMs?: number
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
}

function normalizeHandoffFiles(
  raw: readonly PendingPeerHandoffFile[] | undefined,
): PendingPeerHandoffFile[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  if (raw.length > MAX_HANDOFF_FILES) {
    throw new PeerCollabError('too_many_files', `单次交棒最多附带 ${MAX_HANDOFF_FILES} 个文件`, 400)
  }
  return raw
    .filter((f) => f && typeof f.fileName === 'string' && typeof f.dataBase64 === 'string')
    .map((f) => ({
      fileName: f.fileName.trim() || 'attachment',
      dataBase64: f.dataBase64,
    }))
}

function resolveAuthorizedHandoffTarget(
  deps: PeerHandoffDispatcherDeps,
  scope: ScopedHandoffTarget,
  toQuery: string,
): { readonly selfBot: LarkBotConfig | undefined; readonly target: ResolvedCollabPeer } {
  const listed = deps.listGroupPeers({ botId: scope.botId, chatId: scope.chatId })
  if (!listed.enabled) {
    throw new PeerCollabError(
      'collab_disabled',
      '当前群聊未开启多智能体协作（可在群配置「实验性 → 多智能体协作」中启用）',
      403,
    )
  }

  const target = resolveTargetCollabPeer(listed.peers, toQuery)
  if (!target) {
    throw new PeerCollabError(
      'peer_not_whitelisted',
      `目标伙伴 "${toQuery}" 不在本群多智能体协作白名单中，请先运行 \`workmate peer list\` 查看允许交棒的伙伴`,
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

  const selfBot = deps.store.getBot(scope.botId)
  const selfStatus = deps.connections.listBotStatuses().find((s) => s.botId === scope.botId)
  if (
    target.localBotId === scope.botId ||
    (selfStatus?.botOpenId && target.openId === selfStatus.botOpenId) ||
    (selfBot && target.larkAppId && target.larkAppId === selfBot.larkAppId)
  ) {
    throw new PeerCollabError('peer_self_handoff_forbidden', '不能向自己交棒', 400)
  }

  return { selfBot, target }
}

function validateAndBuildPendingHandoff(
  deps: PeerHandoffDispatcherDeps,
  scope: ScopedHandoffTarget,
  input: StageOrDispatchHandoffInput,
): {
  readonly selfBot: LarkBotConfig | undefined
  readonly target: ResolvedCollabPeer
  readonly pending: PendingPeerHandoff
} {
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

  const { selfBot, target } = resolveAuthorizedHandoffTarget(deps, scope, input.to)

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

  const pending: PendingPeerHandoff = {
    targetOpenId: target.openId,
    targetName: target.name,
    ...(target.localBotId ? { targetLocalBotId: target.localBotId } : {}),
    ...(target.larkAppId ? { targetAppId: target.larkAppId } : {}),
    mode: target.mode,
    summary,
    artifacts,
    files: normalizeHandoffFiles(input.files),
    stagedAtMs: Date.now(),
  }

  return { selfBot, target, pending }
}

function finalRoundError(): PeerCollabError {
  return new PeerCollabError(
    'peer_collab_final_round',
    `final_round：${PEER_COLLAB_FINAL_ROUND_GUIDANCE}`,
    409,
  )
}

function assertImmediateHandoffAllowed(
  inbound: InboundPipeline,
  schedules: ScheduleNotifier | undefined,
  canonicalSessionId: string,
): void {
  if (inbound.isSessionInFinalCollabRound(canonicalSessionId)) {
    throw finalRoundError()
  }
  if (schedules?.isSessionTurnSilenced?.(canonicalSessionId)) {
    throw new PeerCollabError(
      'schedule_turn_silenced',
      '当前定时任务轮次已通过 workmate silence 标记静默，禁止继续交棒',
      409,
    )
  }
}

function buildStagedResult(
  params: {
    readonly botId: string
    readonly chatId: string
    readonly target: ResolvedCollabPeer
    readonly mode: 'local' | 'feishu'
    readonly message: string
    readonly replacedPrevious?: boolean
  },
): StageOrDispatchHandoffResult {
  return {
    staged: true,
    dispatched: false,
    mode: params.mode,
    botId: params.botId,
    chatId: params.chatId,
    target: {
      openId: params.target.openId,
      name: params.target.name,
      ...(params.target.localBotId ? { localBotId: params.target.localBotId } : {}),
    },
    ...(params.replacedPrevious ? { replacedPrevious: true } : {}),
    message: params.message,
  }
}

function tryStageActiveTurnHandoff(
  deps: PeerHandoffDispatcherDeps,
  input: {
    readonly canonicalSessionId?: string
    readonly botId: string
    readonly chatId: string
    readonly target: ResolvedCollabPeer
    readonly pending: PendingPeerHandoff
    readonly immediate: boolean
  },
): StageOrDispatchHandoffResult | undefined {
  const { canonicalSessionId, botId, chatId, target, pending, immediate } = input
  if (!canonicalSessionId) return undefined

  const inbound = deps.getInbound()
  const schedules = deps.getSchedules?.()
  if (immediate) {
    assertImmediateHandoffAllowed(inbound, schedules, canonicalSessionId)
    return undefined
  }

  const inboundStaged = inbound.stagePendingHandoff(canonicalSessionId, pending)
  if (inboundStaged.finalRoundBlocked) {
    throw finalRoundError()
  }
  if (inboundStaged.matched) {
    return buildStagedResult({
      botId,
      chatId,
      target,
      mode: pending.mode,
      message: `已暂存向「${target.name}」的交棒请求，将在本轮主回复发送后自动投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`,
    })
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
    return buildStagedResult({
      botId,
      chatId,
      target,
      mode: pending.mode,
      ...(schedStaged.replacedPrevious ? { replacedPrevious: true } : {}),
      message: schedStaged.replacedPrevious
        ? `已替换本轮先前暂存的交棒请求，将在定时任务主卡片发送后自动向「${target.name}」在同话题投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`
        : `已暂存向「${target.name}」的交棒请求，将在定时任务主卡片发送后自动在同话题投递（请正常输出本轮总结，勿在正文中重复 @ 目标伙伴）`,
    })
  }

  return undefined
}

export async function stageOrDispatchHandoff(
  deps: PeerHandoffDispatcherDeps,
  input: StageOrDispatchHandoffInput,
): Promise<StageOrDispatchHandoffResult> {
  const scope = deps.resolveScopedTarget({
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
    ...(input.botId ? { botId: input.botId } : {}),
    ...(input.chatId ? { chatId: input.chatId } : {}),
    ...(input.enforceCliScope ? { enforceCliScope: true } : {}),
  })

  const { selfBot, target, pending } = validateAndBuildPendingHandoff(deps, scope, input)
  const stagedResult = tryStageActiveTurnHandoff(deps, {
    ...(scope.canonicalSessionId ? { canonicalSessionId: scope.canonicalSessionId } : {}),
    botId: scope.botId,
    chatId: scope.chatId,
    target,
    pending,
    immediate: input.immediate === true,
  })
  if (stagedResult) return stagedResult

  if (!selfBot) {
    throw new PeerCollabError('bot_not_found', `未找到数字伙伴 "${scope.botId}"`, 404)
  }
  const transport = deps.connections.transportFor(selfBot)
  const finish = input.immediate && scope.canonicalSessionId
    ? deps.getInbound().beginImmediateHandoff(scope.canonicalSessionId) : undefined
  const sentIds = await dispatchFeishuHandoff(deps, {
    sourceIds: finish?.sourceIds,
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
  }).catch(error => {
    finish?.(handoffFailure(error))
    throw error
  })
  finish?.('handoff')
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

export async function dispatchScheduledHandoff(
  deps: PeerHandoffDispatcherDeps,
  input: ScheduledPeerHandoffDispatchInput,
): Promise<void> {
  const bot = deps.store.getBot(input.botId)
  if (!bot) {
    deps.ctx.logger.warn(
      `[workmate][schedule][bot=${input.botId}] skipped staged peer handoff: bot not found`,
    )
    return
  }
  const transport = deps.connections.getTransport(bot.id) ?? deps.connections.transportFor(bot)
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

  await deps.dispatchStagedHandoff({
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

function resolveStagedHandoffReplyAnchor(
  msg: InboundLarkMessage,
  replyMode: PeerHandoffDispatchInput['decision']['replyMode'],
  sentReply?: SendLarkReplyResult,
): {
  readonly sentThreadId?: string
  readonly msgThreadId?: string
  readonly replyInThread: boolean
  readonly replyToMessageId?: string
  readonly threadAnchor: string
} {
  const sentThreadId = sentReply?.threadId?.trim() || undefined
  const sentRootId = sentReply?.rootId?.trim() || undefined
  const sentMessageId = sentReply?.messageId?.trim() || undefined
  const msgRootId = msg.rootId?.trim() || undefined
  const msgThreadId = msg.threadId?.trim() || undefined
  const msgId = msg.messageId?.trim() || undefined
  const rootOrExisting = sentRootId || msgRootId
  const replyInThread = Boolean(sentThreadId || msgThreadId || replyMode === 'new-topic')
  const replyToMessageId = rootOrExisting || sentMessageId || msgId
  const threadAnchor =
    sentThreadId ||
    sentRootId ||
    msgRootId ||
    msgThreadId ||
    (replyInThread ? sentMessageId || msgId : undefined) ||
    resolvePeerCollabThreadAnchor(msg)
  return {
    ...(sentThreadId ? { sentThreadId } : {}),
    ...(msgThreadId ? { msgThreadId } : {}),
    replyInThread,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    threadAnchor,
  }
}

async function tryDispatchLocalHandoff(
  deps: PeerHandoffDispatcherDeps,
  input: PeerHandoffDispatchInput,
  anchor: {
    readonly sentThreadId?: string
    readonly msgThreadId?: string
    readonly threadAnchor: string
  },
): Promise<boolean> {
  const localHandoffHandler = deps.getLocalHandoffHandler()
  if (input.pending.mode !== 'local' || !localHandoffHandler) {
    return false
  }
  const { bot, transport, msg, pending, traceId, sessionId } = input
  const startedMs = Date.now()
  try {
    const res = await localHandoffHandler(input)
    if (!res.delivered) return false
    if (!res.eventRecorded) {
      const canonicalThreadId =
        (anchor.sentThreadId?.startsWith('omt_') ? anchor.sentThreadId : undefined) ??
        (anchor.msgThreadId?.startsWith('omt_') ? anchor.msgThreadId : undefined)
      deps.store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'local',
        fromBotId: bot.id,
        rootId: input.sentReply?.rootId ?? msg.rootId ?? msg.messageId, targetAppId: pending.targetAppId, sourceAtMs: msg.createTimeMs,
        ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
        fromSessionId: sessionId,
        ...(pending.targetLocalBotId ? { toBotId: pending.targetLocalBotId } : {}),
        toOpenId: pending.targetOpenId,
        chatId: msg.chatId,
        threadAnchor: anchor.threadAnchor,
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
    return true
  } catch (err) {
    deps.ctx.logger.warn(
      `[workmate][trace=${traceId}][bot=${bot.id}] local peer handoff failed, falling back to Feishu: ${err instanceof Error ? err.message : String(err)}`,
    )
    return false
  }
}

export async function dispatchStagedHandoff(
  deps: PeerHandoffDispatcherDeps,
  input: PeerHandoffDispatchInput,
): Promise<void> {
  const { bot, transport, msg, decision, pending, traceId, sessionId, deliveredRouteKey, sentReply } =
    input
  const anchor = resolveStagedHandoffReplyAnchor(msg, decision.replyMode, sentReply)

  if (await tryDispatchLocalHandoff(deps, input, anchor)) {
    return
  }

  await dispatchFeishuHandoff(deps, {
    bot,
    transport,
    chatId: msg.chatId,
    ...(anchor.replyToMessageId ? { replyToMessageId: anchor.replyToMessageId } : {}),
    replyInThread: anchor.replyInThread,
    threadAnchor: anchor.threadAnchor,
    sourceAtMs: msg.createTimeMs, sourceIds: input.sourceIds ?? [msg.messageId],
    sessionId,
    traceId,
    routeKey: deliveredRouteKey,
    pending,
    hopIndex: input.hopIndex,
  })
}

async function uploadAndSendHandoffFiles(
  transport: LarkBotTransport,
  chatId: string,
  files: readonly PendingPeerHandoffFile[],
  replyToMessageId: string | undefined,
  replyInThread: boolean,
  messageIds: string[],
  effectiveArtifacts: PeerArtifactRef[],
): Promise<void> {
  for (const file of files) {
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
}

function resolveEffectiveFeishuThread(
  store: LarkBridgeStore,
  chatId: string,
  inputAnchorRaw: string | undefined,
  sentThreadIdRaw: string | undefined,
): { readonly effectiveThreadId?: string; readonly effectiveThreadAnchor?: string } {
  const sentThreadId = sentThreadIdRaw?.trim() || undefined
  const inputAnchor = inputAnchorRaw?.trim() || undefined
  if (
    sentThreadId?.startsWith('omt_') &&
    inputAnchor &&
    inputAnchor !== sentThreadId &&
    !inputAnchor.startsWith('omt_')
  ) {
    store.promoteCollabTaskAnchor?.(chatId, inputAnchor, sentThreadId)
  }
  const effectiveThreadId =
    (sentThreadId?.startsWith('omt_') ? sentThreadId : undefined) ??
    (inputAnchor?.startsWith('omt_') ? inputAnchor : undefined)
  const effectiveThreadAnchor = effectiveThreadId || inputAnchor
  return {
    ...(effectiveThreadId ? { effectiveThreadId } : {}),
    ...(effectiveThreadAnchor ? { effectiveThreadAnchor } : {}),
  }
}

function recordFeishuHandoffEvent(
  store: LarkBridgeStore,
  input: FeishuHandoffInput,
  params: {
    readonly status: 'ok' | 'error'
    readonly durationMs: number
    readonly summary: string
    readonly artifacts: readonly PeerArtifactRef[]
    readonly threadAnchor?: string
    readonly threadId?: string
    readonly triggerMessageId?: string
  },
): void {
  store.recordPeerCollabEvent({
    kind: 'handoff',
    mode: 'feishu',
    rootId: input.replyToMessageId, targetAppId: input.pending.targetAppId,
    sourceAtMs: input.sourceAtMs ?? input.pending.stagedAtMs, sourceIds: input.sourceIds,
    fromBotId: input.bot.id,
    ...(input.transport.state?.botOpenId ? { fromOpenId: input.transport.state.botOpenId } : {}),
    ...(input.sessionId ? { fromSessionId: input.sessionId } : {}),
    ...(input.pending.targetLocalBotId ? { toBotId: input.pending.targetLocalBotId } : {}),
    toOpenId: input.pending.targetOpenId,
    chatId: input.chatId,
    ...(params.threadAnchor ? { threadAnchor: params.threadAnchor } : {}),
    ...(params.threadId ? { threadId: params.threadId } : {}),
    ...(params.triggerMessageId ? { triggerMessageId: params.triggerMessageId } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
    hopCount: input.hopIndex,
    status: params.status,
    durationMs: params.durationMs,
    summary: params.summary,
    ...(params.artifacts.length > 0 ? { artifacts: params.artifacts } : {}),
  })
}

async function resolveFeishuHandoffTargetOpenId(
  deps: PeerHandoffDispatcherDeps,
  botId: string,
  chatId: string,
  pending: PendingPeerHandoff,
): Promise<string> {
  if (!isPlaceholderLocalOpenId(pending.targetOpenId)) {
    return pending.targetOpenId.trim()
  }
  const placeholderBotId = pending.targetOpenId.trim().startsWith('local:')
    ? pending.targetOpenId.trim().slice('local:'.length).trim()
    : ''
  const targetLocalBotId = pending.targetLocalBotId?.trim() || placeholderBotId
  if (deps.ensureLocalPeerOpenIds) {
    const resolvedMap: Readonly<Record<string, string>> = await deps
      .ensureLocalPeerOpenIds(botId, chatId)
      .catch(() => ({}) as Record<string, string>)
    const fromMap = targetLocalBotId ? resolvedMap[targetLocalBotId]?.trim() : undefined
    if (fromMap && !isPlaceholderLocalOpenId(fromMap)) {
      return fromMap
    }
  }
  try {
    const listed = deps.listGroupPeers({ botId, chatId })
    const matched = listed.peers.find(
      (p) =>
        !isPlaceholderLocalOpenId(p.openId) &&
        ((targetLocalBotId && p.localBotId === targetLocalBotId) ||
          (pending.targetAppId && p.larkAppId === pending.targetAppId)),
    )
    if (matched) return matched.openId.trim()
  } catch {
    // Fall through to explicit unresolved open_id error below.
  }
  throw new PeerCollabError(
    'peer_open_id_unresolved',
    `无法解析目标伙伴「${pending.targetName}」在当前应用视角下的飞书 open_id，已中止发送飞书原生 @ 交棒（请确认双方均已入群并保持连接）`,
    502,
  )
}

async function dispatchFeishuHandoff(
  deps: PeerHandoffDispatcherDeps,
  input: FeishuHandoffInput,
): Promise<string[]> {
  const startedMs = Date.now()
  const { bot, transport, chatId, replyToMessageId, replyInThread, pending } = input
  const messageIds: string[] = []
  const effectiveArtifacts: PeerArtifactRef[] = [...pending.artifacts]

  try {
    const targetOpenId = await resolveFeishuHandoffTargetOpenId(deps, bot.id, chatId, pending)
    const effectiveInput: FeishuHandoffInput =
      targetOpenId === pending.targetOpenId
        ? input
        : { ...input, pending: { ...pending, targetOpenId } }

    await uploadAndSendHandoffFiles(
      transport,
      chatId,
      pending.files,
      replyToMessageId,
      replyInThread,
      messageIds,
      effectiveArtifacts,
    )

    // Cross-host handoff MUST use native `msg_type: 'text'` with `<at user_id="...">`
    // so Feishu reliably populates `event.message.mentions` for the target bot.
    const text = formatFeishuHandoffMessageText({
      targetOpenId,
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
    const messageId = confirmedReplyId({
      chatId, larkAppId: bot.larkAppId,
      threadId: input.threadAnchor?.startsWith('omt_') ? input.threadAnchor : undefined,
    }, sent)
    if (!messageId) {
      throw new PeerCollabError('peer_handoff_unconfirmed', '缺少与目标话题匹配的交棒回执，无法确认送达', 502)
    }
    messageIds.push(messageId)

    const { effectiveThreadId, effectiveThreadAnchor } = resolveEffectiveFeishuThread(
      deps.store,
      chatId,
      input.threadAnchor,
      sent.threadId,
    )

    recordFeishuHandoffEvent(deps.store, effectiveInput, {
      status: 'ok',
      durationMs: Date.now() - startedMs,
      summary: pending.summary,
      artifacts: effectiveArtifacts,
      ...(effectiveThreadAnchor ? { threadAnchor: effectiveThreadAnchor } : {}),
      ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
      triggerMessageId: messageId,
    })
    deps.store.recordEvent({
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
    deps.ctx.logger.error(
      `[workmate][bot=${bot.id}] peer handoff to "${pending.targetName}" failed: ${errorMsg}`,
    )
    recordFeishuHandoffEvent(deps.store, input, {
      status: 'error',
      durationMs: Date.now() - startedMs,
      summary: `${pending.summary}（失败：${errorMsg}）`,
      artifacts: effectiveArtifacts,
      ...(input.threadAnchor ? { threadAnchor: input.threadAnchor } : {}),
      ...(input.threadAnchor?.startsWith('omt_') ? { threadId: input.threadAnchor } : {}),
    })
    throw err
  }
}
