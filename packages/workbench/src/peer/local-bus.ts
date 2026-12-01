import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  PeerArtifactRefSchema,
  composePeerAskPrompt,
  findLastHumanSenderInHistory,
  isGroupEnabled,
  normalizeReplyText,
  resolveEffectiveAgentRuntime,
  resolveEffectiveWorkingDir,
  resolveMultiMentionCoordinator,
  resolvePeerCollabThreadAnchor,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkGroupConfig,
  type PeerArtifactRef,
} from '@workmate/channel-lark'
import type { AgentToolFacade } from '../agent-tool-facade.js'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import { linkAbortSignals, type ExecutingTurnContext } from '../inbound/turn-state-registry.js'
import type { AgentDecision, SessionCoordinator } from '../session-coordinator.js'
import type { LarkBridgeStore } from '../store.js'
import { TurnAbortedError, runTurnAndCollectReply } from '../turn-runner.js'
import { PeerCollabError, type PeerCollabService } from './collab-service.js'
import type {
  MultiMentionArbitrationResult,
  PeerAskRequestInput,
  PeerAskResult,
  PeerCollabOriginHuman,
  PeerHandoffDispatchInput,
} from './types.js'

export const DEFAULT_PEER_ASK_TIMEOUT_MS = 120_000
export const MIN_PEER_ASK_TIMEOUT_MS = 5_000
export const MAX_PEER_ASK_TIMEOUT_MS = 300_000
export const MAX_PEER_ASK_DEPTH = 2
export const MAX_CONCURRENT_PEER_ASKS = 4
const MAX_PEER_ASK_QUESTION_CHARS = 4_000
const MAX_PEER_ASK_CONTEXT_CHARS = 8_000
const THREAD_HISTORY_LOOKUP_TIMEOUT_MS = 1_500

interface ActivePeerAskState {
  readonly askId: string
  readonly parentSessionId?: string
  readonly ephemeralSessionId?: string
  readonly chatId: string
  readonly threadAnchor?: string
  readonly callChain: readonly string[]
  readonly depth: number
  readonly originReplyToMessageId?: string
  readonly originReplyInThread: boolean
  readonly originHumanUnionId?: string
  readonly controller: AbortController
}

export interface LocalPeerBusHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly sessions: SessionCoordinator
  readonly shutdownSignal: AbortSignal
  readonly getFacade: () => AgentToolFacade
  readonly getInbound: () => InboundPipeline
  readonly getCollabService: () => PeerCollabService
  readonly runTurn?: (
    agent: Parameters<typeof runTurnAndCollectReply>[1],
    content: ContentBlock[],
    options: { readonly signal: AbortSignal; readonly cancelSignal: AbortSignal },
  ) => Promise<string>
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function normalizeAskArtifacts(raw: readonly unknown[] | undefined): PeerArtifactRef[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: PeerArtifactRef[] = []
  for (const item of raw) {
    if (out.length >= 12) break
    const parsed = PeerArtifactRefSchema.safeParse(item)
    if (!parsed.success) {
      throw new PeerCollabError(
        'invalid_artifact',
        `产物引用格式无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
        400,
      )
    }
    if (parsed.data.value.trim()) {
      out.push({
        kind: parsed.data.kind,
        value: parsed.data.value.trim(),
        ...(parsed.data.label?.trim() ? { label: parsed.data.label.trim() } : {}),
      })
    }
  }
  return out
}

function clampAskTimeout(rawMs: number | undefined): number {
  if (rawMs === undefined || !Number.isFinite(rawMs)) return DEFAULT_PEER_ASK_TIMEOUT_MS
  return Math.min(MAX_PEER_ASK_TIMEOUT_MS, Math.max(MIN_PEER_ASK_TIMEOUT_MS, Math.round(rawMs)))
}

/**
 * In-process same-host collaboration bus:
 * - Zero-tail in-process handoff dispatch between co-hosted WorkMate bots
 * - Deterministic multi-`@` serialization (non-coordinator yields with 0ms delay)
 * - Synchronous background silent delegation (`workmate peer ask`) with cycle
 *   detection, depth cap, global concurrency cap, RuntimeConcurrencyLimiter
 *   deadlock bypass, cascading cancel, and target-app human approval backtrace.
 */
export class LocalPeerBus {
  private readonly activeAsksById = new Map<string, ActivePeerAskState>()
  private readonly activeAsksBySession = new Map<string, ActivePeerAskState>()
  private readonly inflightHandoffs = new Set<Promise<void>>()

  constructor(private readonly host: LocalPeerBusHost) {}

  get activeAskCount(): number {
    return this.activeAsksById.size
  }

  private findLocalBotByIdentifier(
    query: { readonly openId?: string; readonly larkAppId?: string; readonly botId?: string },
    statuses: readonly LarkBotStatus[],
    bots: readonly LarkBotConfig[],
  ): { readonly bot: LarkBotConfig; readonly status?: LarkBotStatus } | undefined {
    if (query.botId?.trim()) {
      const bot = bots.find((b) => b.id === query.botId!.trim())
      if (bot) {
        return { bot, status: statuses.find((s) => s.botId === bot.id) }
      }
    }
    if (query.openId?.trim()) {
      const status = statuses.find((s) => s.botOpenId && s.botOpenId === query.openId!.trim())
      if (status) {
        const bot = bots.find((b) => b.id === status.botId)
        if (bot) return { bot, status }
      }
    }
    if (query.larkAppId?.trim()) {
      const bot = bots.find((b) => b.larkAppId === query.larkAppId!.trim())
      if (bot) {
        return { bot, status: statuses.find((s) => s.botId === bot.id) }
      }
    }
    return undefined
  }

  /**
   * Returns true when `peerOpenId` (or `larkAppId`) resolves to an enabled,
   * connected local bot in this WorkMate process whose group `chatId` is
   * enabled with multi-agent collaboration turned on.
   */
  isSameHostCollabBotReady(
    identifier: { readonly openId?: string; readonly larkAppId?: string; readonly botId?: string },
    chatId: string,
  ): { readonly bot: LarkBotConfig; readonly status: LarkBotStatus; readonly group: LarkGroupConfig } | undefined {
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()
    const found = this.findLocalBotByIdentifier(identifier, statuses, bots)
    if (!found || !found.bot.enabled || !found.status?.connected) return undefined
    const group = this.host.store.getGroup(found.bot.id, chatId)
    if (!group || !isGroupEnabled(found.bot, group) || !group.collab?.enabled) return undefined
    return { bot: found.bot, status: found.status, group }
  }

  /**
   * Deterministic same-host multi-`@` coordinator arbitration:
   * - If human mentions >= 2 collab bots and self is NOT the elected coordinator,
   *   and the elected coordinator is an online local bot in this process, yield
   *   immediately (zero LLM, zero delay, zero collision).
   * - If self IS the elected coordinator, return `'lead'` with co-mentioned peers.
   */
  arbitrateSameHostMultiMention(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
  ): MultiMentionArbitrationResult {
    const selfOpenId =
      this.host.connections.getTransport(bot.id)?.state?.botOpenId || msg.botOpenId
    const election = resolveMultiMentionCoordinator({
      msg,
      collab: group.collab,
      ...(selfOpenId ? { selfBotOpenId: selfOpenId } : {}),
      selfBotName: bot.name,
    })
    if (!election) return { action: 'proceed' }

    if (election.isSelfCoordinator) {
      const others = election.mentionedPeers.filter((p) => p.openId !== election.coordinatorOpenId)
      return { action: 'lead', coMentionedPeers: others }
    }

    const peerEntry = group.collab?.peers.find((p) => p.openId === election.coordinatorOpenId)
    const coordReady = this.isSameHostCollabBotReady(
      {
        openId: election.coordinatorOpenId,
        ...(peerEntry?.larkAppId ? { larkAppId: peerEntry.larkAppId } : {}),
        ...(peerEntry?.localBotId ? { botId: peerEntry.localBotId } : {}),
      },
      msg.chatId,
    )
    if (coordReady) {
      return {
        action: 'yield',
        mode: 'local',
        coordinatorOpenId: election.coordinatorOpenId,
        coordinatorName: coordReady.bot.name || election.coordinatorName,
        reason: `同机主控伙伴「${coordReady.bot.name || election.coordinatorName}」在线，确定性退让等待交棒`,
      }
    }

    return { action: 'proceed' }
  }

  /**
   * Dispatches a staged Turn-End handoff directly in-process to a co-hosted
   * WorkMate bot without emitting a redundant `"@Peer ..."` relay tail message.
   * Returns `{ delivered: false }` whenever preconditions aren't met so the
   * caller cleanly falls back to Feishu native `text @`.
   */
  async dispatchLocalHandoff(
    input: PeerHandoffDispatchInput,
  ): Promise<{ readonly delivered: boolean; readonly messageId?: string }> {
    const { bot: sourceBot, transport: sourceTransport, msg, decision, pending, sentReply } = input
    const targetReady = this.isSameHostCollabBotReady(
      {
        ...(pending.targetLocalBotId ? { botId: pending.targetLocalBotId } : {}),
        openId: pending.targetOpenId,
        ...(pending.targetAppId ? { larkAppId: pending.targetAppId } : {}),
      },
      msg.chatId,
    )
    if (!targetReady || targetReady.bot.id === sourceBot.id) {
      return { delivered: false }
    }

    const targetTransport = this.host.connections.getTransport(targetReady.bot.id)
    if (!targetTransport) {
      return { delivered: false }
    }

    // Verify reciprocal allowlist on target bot (fail-closed -> fall back to Feishu).
    const sourceOpenId = sourceTransport.state?.botOpenId?.trim() || msg.botOpenId?.trim() || ''
    const reciprocalPeer = targetReady.group.collab?.peers.find(
      (p) =>
        (sourceOpenId && p.openId === sourceOpenId) ||
        (sourceBot.larkAppId && p.larkAppId === sourceBot.larkAppId) ||
        (p.localBotId && p.localBotId === sourceBot.id),
    )
    if (!reciprocalPeer || reciprocalPeer.allowHandoff === false) {
      return { delivered: false }
    }

    const rootOrExisting = sentReply?.rootId || msg.rootId
    const replyInThread = Boolean(
      sentReply?.threadId || msg.threadId || decision.replyMode === 'new-topic',
    )
    const replyAnchorMessageId =
      rootOrExisting || sentReply?.messageId || msg.replyAnchorMessageId || msg.messageId
    const effectiveArtifacts: PeerArtifactRef[] = [...pending.artifacts]

    // Upload file attachments to the Feishu thread first so humans & target bot share the real files.
    for (const file of pending.files) {
      const buf = Buffer.from(file.dataBase64, 'base64')
      const uploaded = await sourceTransport.uploadFileBuffer(buf, file.fileName)
      await sourceTransport.sendProactiveMessage({
        receiveIdType: 'chat_id',
        receiveId: msg.chatId,
        ...(replyAnchorMessageId ? { replyToMessageId: replyAnchorMessageId, replyInThread } : {}),
        msgType: 'file',
        content: JSON.stringify({ file_key: uploaded.fileKey }),
      })
      effectiveArtifacts.push({ kind: 'file', value: file.fileName })
    }

    const targetOpenId = targetReady.status.botOpenId?.trim() || pending.targetOpenId
    const syntheticId = `local_handoff_${randomUUID().slice(0, 12)}`
    const lines = [`@_user_1 ${pending.summary}`]
    for (const ref of effectiveArtifacts) {
      lines.push(`• ${ref.label?.trim() || ref.kind}：${ref.value}`)
    }
    if (sentReply?.messageId) {
      lines.push(`（交棒来源：${sourceBot.name}，已发布主回复 message_id="${sentReply.messageId}"）`)
    }
    const text = lines.join('\n')

    const syntheticMsg: InboundLarkMessage = {
      botId: targetReady.bot.id,
      larkAppId: targetReady.bot.larkAppId,
      botOpenId: targetOpenId,
      messageId: syntheticId,
      replyAnchorMessageId,
      localBusSynthetic: true,
      chatId: msg.chatId,
      chatType: 'group',
      ...(rootOrExisting ? { rootId: rootOrExisting } : sentReply?.messageId ? { rootId: sentReply.messageId } : {}),
      ...(sentReply?.threadId || msg.threadId ? { threadId: sentReply?.threadId || msg.threadId } : {}),
      ...(sentReply?.messageId ? { parentId: sentReply.messageId } : {}),
      msgType: 'text',
      senderOpenId: reciprocalPeer.openId,
      senderType: 'bot',
      text,
      rawContent: JSON.stringify({ text }),
      mentions: [{ key: '@_user_1', openId: targetOpenId, name: targetReady.bot.name }],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    const inbound = this.host.getInbound()
    const task = inbound
      .handleInbound(targetReady.bot.id, targetTransport, syntheticMsg)
      .catch((err) => {
        this.host.ctx.logger.warn(
          `[workmate][local-bus] synthetic handoff ${syntheticId} (${sourceBot.id} -> ${targetReady.bot.id}) failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
      .finally(() => {
        this.inflightHandoffs.delete(task)
      })
    this.inflightHandoffs.add(task)

    this.host.store.recordEvent({
      botId: sourceBot.id,
      chatId: msg.chatId,
      routeKey: input.deliveredRouteKey,
      sessionId: input.sessionId,
      traceId: input.traceId,
      kind: 'lifecycle',
      summary: `同机直通交棒 → ${targetReady.bot.name}（LocalBus，零群聊尾巴）`,
    })

    return { delivered: true, messageId: syntheticId }
  }

  /**
   * Resolves a human initiator's `open_id` in `targetBot`'s own Feishu app scope
   * so high-risk approval / ask-user cards triggered inside `peer ask` can be
   * confirmed by the original human user in the business group thread.
   */
  private async resolveOriginHumanForTargetBot(input: {
    readonly sourceBotId: string
    readonly targetBot: LarkBotConfig
    readonly chatId: string
    readonly threadRef?: string
    readonly sourceHumanOpenId?: string
    readonly sourceHumanUnionId?: string
  }): Promise<PeerCollabOriginHuman | undefined> {
    let unionId = input.sourceHumanUnionId?.trim() || ''

    // 1. If we only have source bot's human open_id, look up its union_id in telemetry_sender_profiles.
    if (!unionId && input.sourceHumanOpenId?.trim()) {
      try {
        const row = this.host.store.db
          .prepare(
            `SELECT union_id FROM telemetry_sender_profiles
             WHERE bot_id = ? AND open_id = ? AND union_id != '' LIMIT 1`,
          )
          .get(input.sourceBotId, input.sourceHumanOpenId.trim()) as
          | { union_id?: string }
          | undefined
        if (row?.union_id?.trim()) unionId = row.union_id.trim()
      } catch {
        // Ignore lookup errors and fall back to thread history below.
      }
    }

    // 2. Map tenant-global union_id -> target bot's app-scoped open_id.
    if (unionId) {
      try {
        const mapped = this.host.store.db
          .prepare(
            `SELECT open_id, name FROM telemetry_sender_profiles
             WHERE bot_id = ? AND union_id = ? AND sender_type != 'bot'
             ORDER BY updated_at_ms DESC LIMIT 1`,
          )
          .get(input.targetBot.id, unionId) as { open_id?: string; name?: string } | undefined
        if (mapped?.open_id?.trim()) {
          return {
            openId: mapped.open_id.trim(),
            ...(mapped.name?.trim() ? { name: mapped.name.trim() } : {}),
            unionId,
          }
        }
      } catch {
        // Fallback below.
      }
    }

    // 3. Fallback: inspect the target bot's own thread history.
    if (input.threadRef) {
      const targetTransport = this.host.connections.getTransport(input.targetBot.id)
      if (targetTransport && typeof targetTransport.listMessages === 'function') {
        const history = await withTimeout(
          targetTransport
            .listMessages({ chatId: input.chatId, threadId: input.threadRef, limit: 20 })
            .catch(() => undefined),
          THREAD_HISTORY_LOOKUP_TIMEOUT_MS,
        )
        if (history && history.length > 0) {
          const found = findLastHumanSenderInHistory(history)
          if (found) {
            return { ...found, ...(unionId ? { unionId } : {}) }
          }
        }
      }
    }

    return undefined
  }

  /**
   * Synchronous background silent delegation (`workmate peer ask`).
   * Strictly local-only: spawns an isolated ephemeral sub-session on a co-hosted
   * whitelisted bot without posting to Feishu, bypassing RuntimeConcurrencyLimiter
   * (protected by depth <= 2 & global cap <= 4) to eliminate nested starvation deadlock.
   */
  async executePeerAsk(input: PeerAskRequestInput): Promise<PeerAskResult> {
    const startedMs = Date.now()
    const question = input.question?.trim() ?? ''
    if (!question) {
      throw new PeerCollabError('missing_question', '咨询问题（--question）不能为空', 400)
    }
    if (question.length > MAX_PEER_ASK_QUESTION_CHARS) {
      throw new PeerCollabError(
        'question_too_long',
        `咨询问题不能超过 ${MAX_PEER_ASK_QUESTION_CHARS} 字`,
        400,
      )
    }
    const contextText = input.context?.trim() ?? ''
    if (contextText.length > MAX_PEER_ASK_CONTEXT_CHARS) {
      throw new PeerCollabError(
        'context_too_long',
        `补充上下文不能超过 ${MAX_PEER_ASK_CONTEXT_CHARS} 字`,
        400,
      )
    }

    const collabService = this.host.getCollabService()
    const listed = collabService.listGroupPeers({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.enforceCliScope ? { enforceCliScope: true } : {}),
    })
    if (!listed.enabled) {
      throw new PeerCollabError(
        'collab_disabled',
        '当前群聊未开启多智能体协作（可在群配置「实验性 → 多智能体协作」中启用）',
        403,
      )
    }

    const q = input.to.trim()
    const qLower = q.toLowerCase()
    const target =
      listed.peers.find((p) => p.openId === q) ??
      listed.peers.find((p) => p.localBotId && p.localBotId === q) ??
      listed.peers.find((p) => p.larkAppId && p.larkAppId === q) ??
      listed.peers.find((p) => p.name === q) ??
      listed.peers.find((p) => p.name.toLowerCase() === qLower)

    if (!target) {
      throw new PeerCollabError(
        'peer_not_whitelisted',
        `目标伙伴 "${input.to}" 不在本群多智能体协作白名单中`,
        403,
      )
    }
    if (!target.allowAsk) {
      throw new PeerCollabError(
        'peer_ask_disabled',
        `目标伙伴「${target.name}」已禁用后台静默咨询（allowAsk=false）`,
        403,
      )
    }

    const sourceBotId = listed.botId
    const chatId = listed.chatId
    const sourceBot = this.host.store.getBot(sourceBotId)
    if (!sourceBot) {
      throw new PeerCollabError('bot_not_found', `未找到来源数字伙伴 "${sourceBotId}"`, 404)
    }

    if (!target.isLocal || !target.localBotId || !target.connected) {
      throw new PeerCollabError(
        'peer_ask_local_only',
        `目标伙伴「${target.name}」不在本机或当前未连接，workmate peer ask 仅支持同机后台静默委派；跨机协作请改用 workmate peer handoff`,
        400,
      )
    }
    if (target.localBotId === sourceBotId) {
      throw new PeerCollabError('peer_self_ask_forbidden', '不能向自己发起 peer ask', 400)
    }

    const targetBot = this.host.store.getBot(target.localBotId)
    if (!targetBot || !targetBot.enabled) {
      throw new PeerCollabError(
        'peer_ask_local_only',
        `目标伙伴「${target.name}」已停用，无法发起同机后台委派`,
        409,
      )
    }
    const targetGroup = this.host.store.getGroup(targetBot.id, chatId)
    if (targetGroup && !isGroupEnabled(targetBot, targetGroup)) {
      throw new PeerCollabError(
        'peer_target_group_disabled',
        `目标伙伴「${targetBot.name}」未启用本群响应`,
        403,
      )
    }
    // Check reciprocal allowAsk opt-out if target explicitly disabled caller
    const sourceOpenId =
      this.host.connections.getTransport(sourceBotId)?.state?.botOpenId?.trim() || ''
    const reciprocal = targetGroup?.collab?.peers.find(
      (p) =>
        (sourceOpenId && p.openId === sourceOpenId) ||
        (sourceBot.larkAppId && p.larkAppId === sourceBot.larkAppId) ||
        (p.localBotId && p.localBotId === sourceBotId),
    )
    if (reciprocal && reciprocal.allowAsk === false) {
      throw new PeerCollabError(
        'peer_ask_disabled',
        `目标伙伴「${targetBot.name}」的本群配置禁止来自「${sourceBot.name}」的静默咨询`,
        403,
      )
    }

    const facade = this.host.getFacade()
    const identity = facade.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const parentSessionId = identity.canonicalSessionId
    const parentAsk = parentSessionId ? this.activeAsksBySession.get(parentSessionId) : undefined
    const callChain = parentAsk
      ? [...parentAsk.callChain, targetBot.id]
      : [sourceBotId, targetBot.id]
    const depth = parentAsk ? parentAsk.depth + 1 : 1

    if ((parentAsk?.callChain ?? [sourceBotId]).includes(targetBot.id)) {
      throw new PeerCollabError(
        'peer_ask_cycle_detected',
        `检测到循环委派调用链（${callChain.join(' -> ')}），已拦截`,
        409,
      )
    }
    if (depth > MAX_PEER_ASK_DEPTH) {
      throw new PeerCollabError(
        'peer_ask_max_depth',
        `同机静默委派嵌套深度超过上限（最大 ${MAX_PEER_ASK_DEPTH} 层，当前调用链：${callChain.join(' -> ')}）`,
        409,
      )
    }
    if (this.activeAsksById.size >= MAX_CONCURRENT_PEER_ASKS) {
      throw new PeerCollabError(
        'peer_ask_concurrency_limit',
        `当前同机后台静默委派并发已达上限（${MAX_CONCURRENT_PEER_ASKS}），请稍后重试或改用 workmate peer handoff`,
        429,
      )
    }

    const artifacts = normalizeAskArtifacts(input.artifacts)
    const timeoutMs = clampAskTimeout(input.timeoutMs)
    const inbound = this.host.getInbound()
    const parentExecCtx = parentSessionId
      ? inbound.getExecutingTurnContext(parentSessionId)
      : undefined
    const parentCancelSignal = parentSessionId
      ? inbound.getSessionCancelSignal?.(parentSessionId)
      : undefined

    const originReplyToMessageId =
      parentAsk?.originReplyToMessageId ??
      parentExecCtx?.replyToMessageId ??
      parentExecCtx?.rootId ??
      parentExecCtx?.messageId
    const originReplyInThread =
      parentAsk?.originReplyInThread ??
      Boolean(parentExecCtx?.replyInThread || parentExecCtx?.threadId)
    const threadAnchor =
      parentAsk?.threadAnchor ??
      parentExecCtx?.threadId ??
      parentExecCtx?.rootId ??
      parentExecCtx?.messageId

    const sourceHumanOpenId =
      parentExecCtx?.senderType === 'bot'
        ? parentExecCtx.originHumanOpenId
        : parentExecCtx?.senderOpenId
    const originHuman = await this.resolveOriginHumanForTargetBot({
      sourceBotId,
      targetBot,
      chatId,
      ...(threadAnchor ? { threadRef: threadAnchor } : {}),
      ...(sourceHumanOpenId ? { sourceHumanOpenId } : {}),
      ...(parentAsk?.originHumanUnionId ? { sourceHumanUnionId: parentAsk.originHumanUnionId } : {}),
    })

    const askId = `ask_${randomUUID().slice(0, 12)}`
    const askController = new AbortController()
    const askState: ActivePeerAskState = {
      askId,
      ...(parentSessionId ? { parentSessionId } : {}),
      chatId,
      ...(threadAnchor ? { threadAnchor } : {}),
      callChain,
      depth,
      ...(originReplyToMessageId ? { originReplyToMessageId } : {}),
      originReplyInThread,
      ...(originHuman?.unionId ? { originHumanUnionId: originHuman.unionId } : {}),
      controller: askController,
    }
    this.activeAsksById.set(askId, askState)

    let timedOut = false
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      if (!askController.signal.aborted) {
        askController.abort(new TurnAbortedError('user', `同机委派超时（${Math.round(timeoutMs / 1000)}s）`))
      }
    }, timeoutMs)
    timeoutTimer.unref?.()

    const linked = linkAbortSignals([
      this.host.shutdownSignal,
      input.signal,
      parentCancelSignal,
      askController.signal,
    ])

    const routeKey = `peer-ask:${targetBot.larkAppId}:${chatId}:${askId}`
    const chatName =
      this.host.store.resolveChatName(targetBot.id, chatId) ??
      this.host.store.resolveChatName(sourceBotId, chatId)
    const runtime = resolveEffectiveAgentRuntime(targetBot, targetGroup)
    const workingDir = resolveEffectiveWorkingDir(targetBot, targetGroup)
    const workspaceName = this.host.store.resolveGroupWorkspaceName(targetBot, targetGroup, chatName)
    const promptText = composePeerAskPrompt({
      fromBotName: sourceBot.name,
      ...(sourceBot.role?.enabled && sourceBot.role.name.trim()
        ? { fromRoleSummary: sourceBot.role.name.trim() }
        : {}),
      ...(chatName ? { chatName } : {}),
      question,
      ...(contextText ? { context: contextText } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    })

    const syntheticMsg: InboundLarkMessage = {
      botId: targetBot.id,
      larkAppId: targetBot.larkAppId,
      ...(target.openId ? { botOpenId: target.openId } : {}),
      messageId: askId,
      ...(originReplyToMessageId ? { replyAnchorMessageId: originReplyToMessageId } : {}),
      localBusSynthetic: true,
      chatId,
      chatType: 'group',
      ...(threadAnchor ? { rootId: threadAnchor } : {}),
      msgType: 'text',
      ...(sourceOpenId ? { senderOpenId: sourceOpenId } : {}),
      senderType: 'bot',
      text: question,
      rawContent: JSON.stringify({ text: question }),
      mentions: [],
      imageKeys: [],
      createTimeMs: startedMs,
    }

    const decision: AgentDecision = {
      action: 'agent',
      trigger: 'peer-collab',
      routeKey,
      replyMode: 'new-topic',
      sessionMode: 'per_message',
      workingDir,
      workspaceName,
      agentPreset: runtime.agentPreset,
      ...(runtime.runtimeProfileId ? { runtimeProfileId: runtime.runtimeProfileId } : {}),
      ...(runtime.model ? { model: runtime.model } : {}),
      ...(runtime.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
      ...(chatName ? { chatName } : {}),
      turnReminders: [],
      userText: question,
      promptText,
      useCard: false,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: true,
    }

    let ephemeralSessionId: string | undefined
    let unregisterExecCtx: (() => void) | undefined
    try {
      const acquired = await this.host.sessions.acquireAgent(targetBot, syntheticMsg, decision, {
        senderName: sourceBot.name,
        signal: linked.signal,
      })
      ephemeralSessionId = acquired.sessionId
      this.activeAsksBySession.set(ephemeralSessionId, {
        ...askState,
        ephemeralSessionId,
      })

      // Register executing turn context so approval / ask-user cards surface
      // directly in the original Feishu group thread for the human initiator.
      const execCtx: ExecutingTurnContext = {
        botId: targetBot.id,
        larkAppId: targetBot.larkAppId,
        chatId,
        chatType: 'group',
        ...(chatName ? { chatName } : {}),
        ...(sourceOpenId ? { senderOpenId: sourceOpenId } : {}),
        senderType: 'bot',
        senderName: sourceBot.name,
        ...(originHuman?.openId ? { originHumanOpenId: originHuman.openId } : {}),
        ...(originHuman?.name ? { originHumanName: originHuman.name } : {}),
        workingDir,
        routeKey,
        messageId: askId,
        ...(threadAnchor ? { rootId: threadAnchor } : {}),
        replyMode: 'new-topic',
        ...(originReplyToMessageId ? { replyToMessageId: originReplyToMessageId } : {}),
        replyInThread: originReplyInThread,
      }
      unregisterExecCtx = inbound.registerEphemeralExecutingContext?.(ephemeralSessionId, execCtx)

      const runner =
        this.host.runTurn ??
        ((agent, content, opts) =>
          runTurnAndCollectReply(this.host.ctx, agent, content, {
            signal: opts.signal,
            cancelSignal: opts.cancelSignal,
          }))

      const rawReply = await runner(acquired.agent, [{ type: 'text', text: promptText }], {
        signal: this.host.shutdownSignal,
        cancelSignal: linked.signal,
      })
      const answer = normalizeReplyText(rawReply) || '（伙伴已完成检查，无文本输出）'
      const durationMs = Math.max(0, Date.now() - startedMs)

      this.host.store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId,
        ...(threadAnchor ? { threadAnchor } : {}),
        fromBotId: sourceBotId,
        ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
        toBotId: targetBot.id,
        toOpenId: target.openId,
        hopCount: depth,
        maxHops: MAX_PEER_ASK_DEPTH,
        status: 'ok',
        summary: question.slice(0, 120),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        durationMs,
      })

      return {
        mode: 'local',
        fromBotId: sourceBotId,
        toBotId: targetBot.id,
        toBotName: targetBot.name,
        chatId,
        depth,
        durationMs,
        answer,
      }
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedMs)
      const isCancelled =
        !timedOut &&
        (linked.signal.aborted || err instanceof TurnAbortedError)
      const status: 'timeout' | 'cancelled' | 'error' = timedOut
        ? 'timeout'
        : isCancelled
          ? 'cancelled'
          : 'error'
      const errMsg = timedOut
        ? `向「${targetBot.name}」的同机静默委派已超时（${Math.round(timeoutMs / 1000)}s）`
        : isCancelled
          ? `向「${targetBot.name}」的同机静默委派已取消`
          : err instanceof Error
            ? err.message
            : String(err)

      this.host.store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId,
        ...(threadAnchor ? { threadAnchor } : {}),
        fromBotId: sourceBotId,
        ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
        toBotId: targetBot.id,
        toOpenId: target.openId,
        hopCount: depth,
        maxHops: MAX_PEER_ASK_DEPTH,
        status,
        summary: `${question.slice(0, 80)}（${errMsg}）`,
        ...(artifacts.length > 0 ? { artifacts } : {}),
        durationMs,
      })

      if (timedOut) {
        throw new PeerCollabError('peer_ask_timeout', errMsg, 504)
      }
      if (isCancelled) {
        throw new PeerCollabError('peer_ask_cancelled', errMsg, 499)
      }
      throw new PeerCollabError('peer_ask_failed', errMsg, 500)
    } finally {
      clearTimeout(timeoutTimer)
      linked.dispose()
      unregisterExecCtx?.()
      this.activeAsksById.delete(askId)
      if (ephemeralSessionId) {
        this.activeAsksBySession.delete(ephemeralSessionId)
        await this.host.sessions
          .disposeEphemeral(ephemeralSessionId, routeKey, { archive: true })
          .catch(() => {})
      }
    }
  }

  cancelSessionAsks(sessionId: string): number {
    const sid = sessionId.trim()
    if (!sid) return 0
    let count = 0
    for (const state of this.activeAsksById.values()) {
      if (state.parentSessionId !== sid) continue
      if (!state.controller.signal.aborted) {
        state.controller.abort(new TurnAbortedError('user', '父级会话已取消，级联取消同机后台委派'))
        count += 1
      }
    }
    return count
  }

  cancelThreadAsks(chatId: string, threadAnchor?: string): number {
    let count = 0
    for (const state of this.activeAsksById.values()) {
      if (state.chatId !== chatId) continue
      if (threadAnchor && state.threadAnchor && state.threadAnchor !== threadAnchor) continue
      if (!state.controller.signal.aborted) {
        state.controller.abort(new TurnAbortedError('user', '话题 /cancel 级联停止同机后台委派'))
        count += 1
      }
    }
    return count
  }

  dispose(): void {
    for (const state of this.activeAsksById.values()) {
      if (!state.controller.signal.aborted) {
        state.controller.abort(new TurnAbortedError('disposed', '服务正在关闭'))
      }
    }
    this.activeAsksById.clear()
    this.activeAsksBySession.clear()
  }
}
