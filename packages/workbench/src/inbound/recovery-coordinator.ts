import { resolveEffectiveRouterConfig } from '@workmate/channel-lark'
import { routeApps } from '../apps.js'
import { isPinnedApps, sameAppsRecipient } from '../apps/turn.js'
import { isQuestionReply, questionReplyDecision } from '../ask-user-resume.js'
import type {
  InboundLarkMessage,
  LarkBotConfig,
  LarkBotTransport,
  LarkGroupConfig,
} from '@workmate/channel-lark'
import {
  clearHotReloadRecoveryReport,
  updateHotReloadRecoveryReport,
  type HotReloadRecoveryDelta,
} from '../hot-reload-handoff.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import type { AgentDecision } from '../session-coordinator.js'
import { resolveExistingBindingDecision } from '../session-resume-policy.js'
import {
  canAutoResumePendingTurn,
  inspectPersistedTurnCompletion,
} from '../turn-recovery.js'
import type { TopicExecution } from '../topics/topic-execution.js'
import type { LarkPendingTurn } from '../types.js'
import { appsSource } from './apps-recall.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import {
  normalizeOriginHuman,
  resolveBatchOriginHuman,
  type BatchOriginHumanResolution,
} from './origin-human.js'
import {
  buildSessionRecoveryPlans,
  mergeReplayPendingBatch,
  type PendingTurnGroup,
  type SessionRecoveryPlan,
} from './recovery-grouping.js'
import {
  createRecoveredReplyTargets,
  deliverRecoveredCompletedTurn,
  runLiveTurnReattach,
  sameRecoveredReplyScope,
} from './recovery-live-reattach.js'
import { persistedHandoff } from './topic-settlement.js'
import { isHumanThreadMention, replayMentionIds, restoreThreadSupplement } from './thread-participation.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import type { TurnRoutingCoordinator } from './routing-coordinator.js'
import {
  closePendingTurnOrphanCot,
  createTraceId,
  disabledCancelSummary,
  transitionTurnLifecycle,
  type ActiveTurnRecord,
  type InboundPipelineHost,
  type RecoveryRunContext,
  type TurnStateRegistry,
} from './turn-state-registry.js'

const SHUTDOWN_TURN_CLEANUP_TIMEOUT_MS = 2_000
const STALE_PENDING_TURN_MAX_AGE_MS = 24 * 60 * 60_000

interface RecoveryHooks {
  readonly onPrimarySlotAcquired?: () => void
  readonly onPrimarySettled?: () => void
}

function countIntermediates(members: readonly LarkPendingTurn[]): number {
  return members.reduce((sum, m) => sum + (m.intermediateSentCount ?? 0), 0)
}

// A saved assistant message can identify a page before its pending row was
// updated. Use that evidence for cancellation only, never to grant a capability.
function recoverySource(member: LarkPendingTurn, bot?: LarkBotConfig, detected?: boolean): LarkPendingTurn {
  const msg = member.inboundMsg
  if (!detected || !bot || !msg || msg.appsDelivery || msg.mergedInput) return member
  return { ...member, inboundMsg: { ...msg, appsDelivery: { mode: 'auto', agentPreset: bot.agentPreset } } }
}

export type ReplayTurnRunner = (
  bot: LarkBotConfig,
  transport: LarkBotTransport,
  msg: InboundLarkMessage,
  decision: AgentDecision,
  groupConfig: LarkGroupConfig | undefined,
  traceId: string,
  recovery: RecoveryRunContext,
  originHuman?: PeerCollabOriginHuman,
) => Promise<void>

/**
 * Coordinates shutdown/hot-reload suspension, persisted `pending_turns` recovery,
 * already-completed reply delivery, live hot-reload agent reattachment, and
 * replay fallback.
 */
export class TurnRecoveryCoordinator {
  private readonly recoveringTurnIds = new Set<string>()
  private readonly recoveryTasks = new Set<Promise<void>>()

  constructor(
    private readonly host: InboundPipelineHost,
    private readonly registry: TurnStateRegistry,
    private readonly hydrator: InboundPayloadHydrator,
    private readonly delivery: TurnReplyDelivery,
    private readonly routing: TurnRoutingCoordinator,
    private readonly runReplayTurn: ReplayTurnRunner,
  ) {}

  get recoveringCount(): number {
    return this.recoveringTurnIds.size
  }

  async waitForRecoveries(): Promise<void> {
    while (this.recoveryTasks.size > 0) {
      await Promise.allSettled([...this.recoveryTasks])
    }
  }

  private recordHotReloadDelta(delta: HotReloadRecoveryDelta): void {
    const dataDir = this.host.dataDir
    if (!dataDir) return
    const updated = updateHotReloadRecoveryReport(dataDir, delta)
    this.host.onHotReloadRecoveryUpdated?.(updated)
  }

  async recoverStalePendingTurns(botId?: string, nowMs = Date.now()): Promise<number> {
    const stale = this.host.store.listPendingTurns().filter((item) => {
      if (botId && item.botId !== botId) return false
      if (this.registry.activeTurns.has(item.id) || this.recoveringTurnIds.has(item.id)) return false
      // The durable question claim owns queued replies. Never route an answer as a fresh inbound command.
      if (isQuestionReply(item.id) && !item.userMessageId && item.targetTurn === undefined) {
        this.host.store.deletePendingTurn(item.id)
        return false
      }
      return true
    })
    if (stale.length === 0) return 0

    const hasHotReloadTurns = stale.some((item) => item.interruptKind === 'hot_reload')
    if (hasHotReloadTurns && this.host.dataDir && !botId) {
      clearHotReloadRecoveryReport(this.host.dataDir)
    }

    const plans = buildSessionRecoveryPlans(stale.map(restoreThreadSupplement))
    let recovered = 0
    for (const plan of plans) {
      recovered += await this.recoverSessionPlan(plan, nowMs)
    }
    return recovered
  }

  /**
   * Preserves recoverable in-flight turns in SQLite (`status: 'interrupted'`) with their
   * Feishu reaction intact so the next process resumes them seamlessly without error spam.
   */
  async suspendActiveTurnsForShutdown(
    options: { readonly preserveLiveAgents?: boolean } = {},
  ): Promise<void> {
    const preserveLiveAgents = Boolean(options.preserveLiveAgents)
    const nowMs = Date.now()
    const recoverable: ActiveTurnRecord[] = []
    const nonRecoverable: ActiveTurnRecord[] = []

    for (const record of this.registry.activeTurns.values()) {
      if (record.settled) continue
      if (this.registry.isAppsTurnRecalled(record)) {
        transitionTurnLifecycle(record, 'cancelled_recall', { settle: true })
        continue
      }
      transitionTurnLifecycle(record, 'suspended_reload', { settle: true })
      const isExecutingTurn = record.targetTurn !== undefined || Boolean(record.userMessageId)
      const canPreserveLive =
        preserveLiveAgents &&
        Boolean(record.sessionId) &&
        Boolean(record.inboundMsg) &&
        isExecutingTurn
      if (canPreserveLive || canAutoResumePendingTurn(record, nowMs, { phase: 'shutdown' })) {
        recoverable.push(record)
      } else {
        nonRecoverable.push(record)
      }
    }
    this.registry.activeTurns.clear()
    this.host.onActivityChange?.()

    for (const record of recoverable) {
      const isExecutingTurn = record.targetTurn !== undefined || Boolean(record.userMessageId)
      record.status = 'interrupted'
      record.interruptedAtMs = nowMs
      record.interruptKind = preserveLiveAgents ? 'hot_reload' : 'graceful_shutdown'
      this.registry.persistActiveTurn(record, { force: true })
      this.host.store.recordEvent({
        botId: record.botId,
        chatId: record.chatId,
        ...(record.chatName ? { chatName: record.chatName } : {}),
        routeKey: record.routeKey,
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
        traceId: record.traceId,
        kind: 'lifecycle',
        summary: preserveLiveAgents
          ? isExecutingTurn
            ? '飞书桥接热更新切包，已保持后台会话运行，重载后自动续传'
            : '飞书桥接热更新切包，已保存排队追问待重载后顺序续传'
          : '服务重载或停机，已保存处理中任务待重启自动恢复',
      })
    }

    for (const record of nonRecoverable) {
      this.host.store.deletePendingTurn(record.id, 'interrupted')
    }

    const recoverableWithCot = recoverable.filter(
      (r) => Boolean(r.cotController) || Boolean(r.cotId && r.cotMessageId),
    )
    if (nonRecoverable.length === 0 && recoverableWithCot.length === 0) return

    const cotCloseTimeoutMs = Math.max(400, SHUTDOWN_TURN_CLEANUP_TIMEOUT_MS - 300)
    const recoverableCotNotice = preserveLiveAgents
      ? '服务热更新重载，正在后台继续执行…'
      : '服务重启中，将自动恢复执行'

    const work = Promise.all([
      ...recoverableWithCot.map(async (record) => {
        if (preserveLiveAgents) {
          await this.delivery.pauseTurnCotForHandoff(record, {
            notice: recoverableCotNotice,
            timeoutMs: cotCloseTimeoutMs,
          })
          this.registry.persistActiveTurn(record, { force: true })
          return
        }
        await this.delivery.closeTurnCot(record, 'done', {
          notice: recoverableCotNotice,
          timeoutMs: cotCloseTimeoutMs,
        })
        if (!record.cotController && !record.cotId) {
          this.registry.persistActiveTurn(record, { force: true })
        }
      }),
      ...nonRecoverable.map(record => this.notifyInterrupted(
        record.transport, record, record.intermediateSentCount, '本轮执行因服务重载或停机已中断',
        notice => this.delivery.closeTurnCot(record, 'interrupted', { notice, timeoutMs: cotCloseTimeoutMs }),
      )),
    ])

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_TURN_CLEANUP_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      await Promise.race([work, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private filterRecalledMembers(members: readonly LarkPendingTurn[]): {
    readonly surviving: LarkPendingTurn[]
    readonly recalledCount: number
  } {
    const surviving: LarkPendingTurn[] = []
    let recalledCount = 0
    for (const m of members) {
      // Page revocation owns deferred deletion when storage cannot be written.
      if (this.registry.isAppsTurnRecalled(m)) {
        recalledCount += 1
        continue
      }
      if (m.inboundMsg?.threadRetired) {
        this.registry.retirePendingThreadTurn(m)
        recalledCount += 1
        continue
      }
      const mergedGroup = m.inboundMsg?.mergedInput && m.inboundMsg.chatType === 'group'
      if (this.registry.isMessageRecalled(m.botId, m.messageId, Date.now(), m.chatId) ||
          this.host.store.outboundCardRepo?.isRecalled(m.messageId, {
            chatId: m.chatId, botId: mergedGroup ? undefined : m.botId,
          })) {
        const summary = '原消息已撤回，已跳过重启恢复'
        this.host.store.deletePendingTurn(m.id)
        if (m.cotId && m.cotMessageId) {
          const recalledTransport = this.host.connections.getTransport(m.botId)
          void closePendingTurnOrphanCot(recalledTransport, m, 'error', summary)
        }
        this.host.store.recordEvent({
          botId: m.botId,
          chatId: m.chatId,
          ...(m.chatName ? { chatName: m.chatName } : {}),
          routeKey: m.routeKey,
          ...(m.sessionId ? { sessionId: m.sessionId } : {}),
          ...(m.traceId ? { traceId: m.traceId } : {}),
          kind: 'lifecycle',
          summary,
        })
        recalledCount += 1
      } else {
        surviving.push(m)
      }
    }
    return { surviving, recalledCount }
  }

  private async handleOfflinePendingGroup(
    lead: LarkPendingTurn,
    survivingMembers: readonly LarkPendingTurn[],
    nowMs: number,
  ): Promise<number> {
    const bot = this.host.store.getBot(lead.botId)
    const expired = nowMs - lead.startedAtMs > STALE_PENDING_TURN_MAX_AGE_MS
    if (bot?.enabled && !expired) return 0
    const resolveCleanupTransport = (botId: string): LarkBotTransport | undefined => {
      const existing = this.host.connections.getTransport(botId)
      if (existing) return existing
      const cfg = botId === lead.botId ? bot : this.host.store.getBot(botId)
      if (!cfg?.larkAppId || !cfg?.larkAppSecret) return undefined
      return typeof this.host.connections.transportFor === 'function'
        ? this.host.connections.transportFor(cfg)
        : undefined
    }
    const cleanupTasks: Array<Promise<unknown>> = []
    for (const member of survivingMembers) {
      this.host.store.deletePendingTurn(member.id, 'interrupted')
      const needsRemoteCleanup = Boolean(
        member.reactionId || (member.cotId && member.cotMessageId),
      )
      const cleanupTransport = needsRemoteCleanup
        ? resolveCleanupTransport(member.botId)
        : undefined
      if (cleanupTransport) {
        if (member.reactionId && typeof cleanupTransport.removeReaction === 'function') {
          cleanupTasks.push(
            cleanupTransport.removeReaction(member.messageId, member.reactionId).catch(() => {
              // Best-effort reaction cleanup when abandoning offline/expired pending turn.
            }),
          )
        }
        if (
          member.cotId &&
          member.cotMessageId &&
          typeof cleanupTransport.completeCotMessage === 'function'
        ) {
          cleanupTasks.push(
            closePendingTurnOrphanCot(
              cleanupTransport,
              member,
              'error',
              '本轮执行因服务重启中断',
            ).catch(() => {
              // Best-effort orphan CoT closure when abandoning offline/expired pending turn.
            }),
          )
        }
      }
      this.host.store.recordEvent({
        botId: member.botId,
        chatId: member.chatId,
        ...(member.chatName ? { chatName: member.chatName } : {}),
        routeKey: member.routeKey,
        ...(member.sessionId ? { sessionId: member.sessionId } : {}),
        ...(member.traceId ? { traceId: member.traceId } : {}),
        kind: 'error',
        summary: '本轮执行因服务重启中断',
      })
    }
    if (cleanupTasks.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_TURN_CLEANUP_TIMEOUT_MS)
        timer.unref?.()
      })
      try {
        await Promise.race([Promise.allSettled(cleanupTasks), timeout])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    return survivingMembers.length
  }

  private async cleanupDisabledPendingGroup(
    transport: LarkBotTransport,
    survivingMembers: readonly LarkPendingTurn[],
    disabledScope: 'bot' | 'group',
  ): Promise<number> {
    for (const member of survivingMembers) {
      this.host.store.deletePendingTurn(member.id, 'interrupted')
      if (member.reactionId) {
        await transport.removeReaction(member.messageId, member.reactionId).catch(() => {})
      }
      await closePendingTurnOrphanCot(
        transport,
        member,
        'error',
        disabledCancelSummary(disabledScope, '已跳过重启恢复'),
      )
      this.host.store.recordEvent({
        botId: member.botId,
        chatId: member.chatId,
        ...(member.chatName ? { chatName: member.chatName } : {}),
        routeKey: member.routeKey,
        ...(member.sessionId ? { sessionId: member.sessionId } : {}),
        ...(member.traceId ? { traceId: member.traceId } : {}),
        kind: 'lifecycle',
        summary: disabledCancelSummary(disabledScope, '已跳过重启恢复'),
      })
    }
    return survivingMembers.length
  }

  private async tryDeliverAlreadyCompletedGroup(input: {
    readonly bot: LarkBotConfig | undefined
    readonly transport: LarkBotTransport
    readonly item: LarkPendingTurn
    readonly survivingMembers: readonly LarkPendingTurn[]
    readonly groupConfig: LarkGroupConfig | undefined
    readonly totalSentIntermediates: number
  }): Promise<boolean> {
    const { bot, transport, item, survivingMembers, groupConfig, totalSentIntermediates } =
      input
    if (!item.sessionId) return false
    const effectiveGroupConfig = item.inboundMsg?.chatType === 'group' ? groupConfig : undefined
    const sendIntermediateEnabled = Boolean(
      bot &&
        (effectiveGroupConfig?.intermediateMessages === 'on'
          ? true
          : effectiveGroupConfig?.intermediateMessages === 'off'
            ? false
            : bot.sendIntermediateMessages),
    )
    const inspection = await inspectPersistedTurnCompletion(
      this.host.ctx,
      item.sessionId,
      item.messageId,
      {
        ...(item.targetTurn !== undefined ? { targetTurn: item.targetTurn } : {}),
        ...(item.userMessageId ? { userMessageId: item.userMessageId } : {}),
        skipFirstIntermediates: totalSentIntermediates,
        includeIntermediate: sendIntermediateEnabled,
      },
    )
    if (inspection.state !== 'completed') return false
    if (this.host.isDisposed()) return true

    // /stop, recall and thread reassignment can delete rows during inspection.
    // Claim each survivor and register its in-flight cancellation without yielding.
    const ready = survivingMembers.filter(member =>
      this.stillPending(recoverySource(member, bot, inspection.appsDetected)))
    const last = ready.at(-1)
    if (!last) return true
    // Claiming the persisted row precedes a potentially slow CoT close. Keep
    // this topic busy until the actual delivery execution has taken over.
    const admissions = this.host.topics?.captureAdmissions?.(ready)
    const reservation = last.inboundMsg && this.host.topics?.beginExecution({
      msg: last.inboundMsg, routeKey: last.routeKey, replyMode: last.replyMode, admissions,
      startedAtMs: last.startedAtMs, sessionId: last.sessionId, recovery: true, reservation: true,
      recoverySources: () => ready.flatMap(member => member.inboundMsg ? [member.inboundMsg] : []),
    })
    try {
      const claimed = ready.filter(member => this.host.store.deletePendingTurn(member.id))
      if (!claimed.length) return true
      const tracked = claimed.map(member => this.trackRecoveredDelivery(member, inspection.appsDetected, bot))
      const targets = createRecoveredReplyTargets(item, tracked, () => this.host.isDisposed(), inspection.appsDetected)
      try {
        await Promise.all(claimed.map(member => closePendingTurnOrphanCot(transport, member, 'done')))
        const lead = claimed.at(-1)!
        await deliverRecoveredCompletedTurn(this.host, this.hydrator, {
          bot, transport, turn: lead, peerTurns: claimed.slice(0, -1), groupConfig, targets, admissions,
          appsDetected: inspection.appsDetected,
          replyText: inspection.replyText,
          missedIntermediates: inspection.missedIntermediates,
          silencedByTool: inspection.silencedByTool,
          ...(inspection.silenceReason ? { silenceReason: inspection.silenceReason } : {}),
          fromHotReload: lead.interruptKind === 'hot_reload',
        })
        if (lead.interruptKind === 'hot_reload' && targets.survivors().length > 0) {
          this.recordHotReloadDelta({ completedDuringSwapCount: 1 })
        }
      } finally {
        targets.dispose()
        for (const entry of tracked) entry.release()
      }
    } finally {
      if (reservation) {
        reservation.outcome = reservation.hasSuccessor?.() ? 'joined' : 'interrupted'
        await reservation.finish()
      }
    }
    return true
  }

  private trackRecoveredDelivery(source: LarkPendingTurn, appsDetected?: boolean, bot?: LarkBotConfig) {
    const controller = new AbortController()
    // The sender and recall handler share a local copy of the receipt. A
    // deliberate retirement can then disarm just that card before DELETE.
    const msg = source.inboundMsg && { ...source.inboundMsg }
    const member = { ...source, inboundMsg: msg }
    const appsTurn = recoverySource(member, bot, appsDetected)
    const release = this.registry.trackInflightController(
      member.botId, member.chatId, msg?.chatType ?? (member.trigger === 'p2p' ? 'p2p' : 'group'),
      member.messageId, controller, {
        appsTurn, routeKey: member.routeKey, sessionId: member.sessionId, cotMessageId: member.cotMessageId,
        humanThreadMention: msg && isHumanThreadMention(msg, member.trigger),
        replayMentionIds: replayMentionIds(member),
        rootId: msg?.rootId, threadId: msg?.threadId, senderOpenId: msg?.senderOpenId,
      },
    )
    return { member, signal: controller.signal, release }
  }

  private async resolveRecoveredOriginHuman(input: {
    readonly bot: LarkBotConfig | undefined
    readonly transport: LarkBotTransport
    readonly members: readonly LarkPendingTurn[]
    readonly lead: LarkPendingTurn
    readonly groupConfig: LarkGroupConfig | undefined
  }): Promise<BatchOriginHumanResolution> {
    const { bot, transport, members, lead, groupConfig } = input
    const botId = bot?.id ?? lead.botId
    const persisted = resolveBatchOriginHuman(
      members.map((m) => m.originHuman),
      (origin) =>
        this.host.identity?.resolveCanonicalMemberId({
          botId,
          ...(origin.openId ? { openId: origin.openId } : {}),
          ...(origin.unionId ? { unionId: origin.unionId } : {}),
        }).unionId,
    )
    if (persisted.originHuman || persisted.conflict) return persisted

    // Compatibility fallback for peer-collab turns persisted prior to migration 022
    // (e.g. a lossless hot-reload upgrading from an older bundle without `origin_human_json`).
    // Never scrape thread history for automation-originated LocalBus handoffs so a schedule
    // with `delegateCreatorIdentity: false` cannot accidentally pick up an unrelated human.
    if (
      lead.trigger !== 'peer-collab' ||
      !bot ||
      !lead.inboundMsg ||
      lead.inboundMsg.localBusAutomationOrigin === true ||
      !groupConfig?.collab?.enabled ||
      !this.host.peerCollab
    ) {
      return persisted
    }
    const snapshot = await this.host.peerCollab
      .resolveInboundCollabSnapshot(bot, transport, lead.inboundMsg, groupConfig)
      .catch(() => undefined)
    const fallbackOrigin = normalizeOriginHuman(snapshot?.originHuman)
    return fallbackOrigin ? { originHuman: fallbackOrigin, conflict: false } : persisted
  }

  private tryLaunchLiveReattachGroup(input: {
    readonly bot: LarkBotConfig | undefined
    readonly transport: LarkBotTransport
    readonly liveAgent: import('@deepseek-ai/dsh-agent').Agent | undefined
    readonly item: LarkPendingTurn
    readonly survivingMembers: readonly LarkPendingTurn[]
    readonly groupConfig: LarkGroupConfig | undefined
    readonly totalSentIntermediates: number
    readonly nowMs: number
    readonly recoveredOrigin?: BatchOriginHumanResolution
    readonly releaseRecoveringIds: () => void
    readonly onSlotAcquired?: () => void
    readonly onSettledWithoutSlot?: () => void
  }): boolean {
    const {
      bot,
      transport,
      liveAgent,
      item,
      survivingMembers,
      groupConfig,
      totalSentIntermediates,
      nowMs,
      recoveredOrigin,
      releaseRecoveringIds,
      onSlotAcquired,
      onSettledWithoutSlot,
    } = input
    const canAttemptLiveReattach = Boolean(
      liveAgent &&
        bot?.enabled &&
        item.sessionId &&
        item.inboundMsg &&
        (item.targetTurn !== undefined ||
          Boolean(item.userMessageId) ||
          item.interruptKind === 'hot_reload'),
    )
    if (!canAttemptLiveReattach || !liveAgent || !bot || !item.sessionId || !item.inboundMsg) {
      return false
    }
    const knownChatName =
      item.chatName ||
      (item.inboundMsg.chatType === 'group'
        ? this.host.store.resolveChatName(bot.id, item.inboundMsg.chatId)
        : undefined)
    const binding = isQuestionReply(item.id) ? this.host.store.getBinding(item.routeKey) : undefined
    if (isQuestionReply(item.id) && binding?.sessionId !== item.sessionId) return false
    const decision = binding
      ? questionReplyDecision(bot, groupConfig, binding, item.inboundMsg, {
          routeKey: item.routeKey, sessionMode: 'thread', replyMode: item.replyMode,
        })
      : this.routing.resolveDecisionForMessage(bot, item.inboundMsg, groupConfig, knownChatName, { recovering: survivingMembers })
    if (decision.action !== 'agent') return false
    if (survivingMembers.some(m => isPinnedApps(m.inboundMsg?.appsDelivery)) &&
        (survivingMembers.length !== 1 || !sameAppsRecipient(item, bot, item.inboundMsg, decision.replyMode))) return false
    const isHotReload = item.interruptKind === 'hot_reload'
    if (isHotReload) {
      this.recordHotReloadDelta({ reattachedCount: 1 })
    }
    let slotNotified = false
    const notifySlotOnce = () => {
      if (slotNotified) return
      slotNotified = true
      onSlotAcquired?.()
    }
    const task = runLiveTurnReattach(
      {
        host: this.host,
        registry: this.registry,
        hydrator: this.hydrator,
        delivery: this.delivery,
        onReattachNotFoundReplay: (fallback) =>
          this.launchReplayRecoveryTask({
            bot: fallback.bot,
            transport: fallback.transport,
            item: fallback.lead,
            peerItems: fallback.peerItems,
            groupConfig: fallback.groupConfig,
            nowMs: Date.now(),
            forceSessionId: fallback.sessionId,
            ...(fallback.onTurnSlotAcquired
              ? { onTurnSlotAcquired: fallback.onTurnSlotAcquired }
              : {}),
          }),
        onHotReloadReattachMissed: () => {
          this.recordHotReloadDelta({ reattachedCount: -1 })
        },
      },
      {
        bot,
        transport,
        liveAgent,
        sessionId: item.sessionId,
        lead: item,
        members: survivingMembers,
        decision: routeApps(bot, item.inboundMsg, decision, resolveEffectiveRouterConfig(bot, groupConfig),
          this.host.store, item.inboundMsg.appsDelivery).decision,
        groupConfig,
        ...(knownChatName ? { resolvedChatName: knownChatName } : {}),
        skipFirstIntermediates: totalSentIntermediates,
        nowMs,
        ...(recoveredOrigin?.originHuman ? { recoveredOriginHuman: recoveredOrigin.originHuman } : {}),
        ...(recoveredOrigin?.conflict ? { originHumanAmbiguous: true } : {}),
        onSlotAcquired: notifySlotOnce,
      },
    )
      .catch((err) => {
        this.host.ctx.logger.warn(
          `[workmate][bot=${bot.id}][msg=${item.messageId}] live hot-reload reattach failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
      .finally(() => {
        this.recoveryTasks.delete(task)
        releaseRecoveringIds()
        if (!slotNotified) {
          onSettledWithoutSlot?.()
        }
      })
    this.recoveryTasks.add(task)
    return true
  }

  private stillPending(member: LarkPendingTurn): boolean {
    return this.host.store.hasPendingTurn(member.id) && !this.registry.isAppsTurnRecalled(member)
  }

  private isPendingRecovery(member: LarkPendingTurn): boolean {
    return !this.registry.activeTurns.has(member.id) &&
      !this.recoveringTurnIds.has(member.id) && this.host.store.hasPendingTurn(member.id)
  }

  private async recoverSessionPlan(plan: SessionRecoveryPlan, nowMs: number): Promise<number> {
    const rawFollowups = plan.queuedFollowups.filter(member => this.isPendingRecovery(member))
    const { surviving: survivingFollowups, recalledCount: recalledFollowups } =
      this.filterRecalledMembers(rawFollowups)

    // A persisted primary can finish sending before its queued follow-ups even
    // enter the executor. Reserve their topics until replay takes over or aborts.
    const queuedTopics = new Map<string, TopicExecution>()
    for (const followup of survivingFollowups) {
      this.recoveringTurnIds.add(followup.id)
      const execution = followup.inboundMsg && this.host.topics?.beginExecution({
        admissions: this.host.topics?.captureAdmissions?.([followup]),
        msg: followup.inboundMsg, routeKey: followup.routeKey, replyMode: followup.replyMode,
        startedAtMs: followup.startedAtMs, sessionId: followup.sessionId, recovery: true, reservation: true,
      })
      if (execution) queuedTopics.set(followup.id, execution)
    }
    if (survivingFollowups.length > 0) {
      this.host.onActivityChange?.()
    }

    const releaseFollowupId = (id: string) => {
      const reservation = queuedTopics.get(id)
      if (reservation) {
        queuedTopics.delete(id)
        reservation.outcome = reservation.hasSuccessor?.() ? 'joined' : 'interrupted'
        const task = reservation.finish().catch(error => {
          this.host.ctx.logger.warn(`[workmate][topics] queued recovery settlement failed: ${String(error)}`)
        }).finally(() => this.recoveryTasks.delete(task))
        this.recoveryTasks.add(task)
      }
      if (this.recoveringTurnIds.delete(id)) {
        this.host.onActivityChange?.()
      }
    }

    let followupsDispatched = false
    const dispatchFollowupsOnce = () => {
      if (followupsDispatched) return
      followupsDispatched = true
      if (survivingFollowups.length === 0) return
      void this.dispatchQueuedFollowups(survivingFollowups, plan.sessionId, nowMs, releaseFollowupId)
    }

    let primaryCount = 0
    try {
      primaryCount = await this.recoverPendingTurnGroup(plan.primary, nowMs, {
        onPrimarySlotAcquired: dispatchFollowupsOnce,
        onPrimarySettled: dispatchFollowupsOnce,
      })
    } finally {
      if (!followupsDispatched && this.recoveringTurnIds.size > 0) {
        // Primary completed synchronously or exited early without handing off to an async task.
        dispatchFollowupsOnce()
      }
    }
    return primaryCount + recalledFollowups + survivingFollowups.length
  }

  private async dispatchQueuedFollowups(
    followups: readonly LarkPendingTurn[],
    sessionId: string | undefined,
    nowMs: number,
    releaseFollowupId: (id: string) => void,
  ): Promise<void> {
    for (const followup of followups) {
      if (!this.stillPending(followup)) {
        releaseFollowupId(followup.id)
        continue
      }
      const transport = this.host.connections.getTransport(followup.botId)
      if (!transport) {
        await this.handleOfflinePendingGroup(followup, [followup], nowMs)
        releaseFollowupId(followup.id)
        continue
      }
      const bot = this.host.store.getBot(followup.botId)
      const groupConfig =
        typeof this.host.store.getEffectiveGroup === 'function'
          ? this.host.store.getEffectiveGroup(followup.botId, followup.chatId)
          : this.host.store.getGroup(followup.botId, followup.chatId)
      const pendingChatType =
        followup.inboundMsg?.chatType ?? (followup.trigger === 'p2p' ? 'p2p' : 'group')
      const disabledScope = this.registry.getDisabledScope(
        followup.botId,
        pendingChatType,
        followup.chatId,
      )
      if (disabledScope) {
        await this.cleanupDisabledPendingGroup(transport, [followup], disabledScope)
        releaseFollowupId(followup.id)
        continue
      }
      if (bot?.enabled && canAutoResumePendingTurn(followup, nowMs, { phase: 'startup' })) {
        const recoveredOrigin = await this.resolveRecoveredOriginHuman({
          bot,
          transport,
          members: [followup],
          lead: followup,
          groupConfig,
        })
        if (!this.stillPending(followup)) {
          releaseFollowupId(followup.id)
          continue
        }
        const started = this.launchReplayRecoveryTask({
          bot,
          transport,
          item: followup,
          groupConfig,
          nowMs,
          forceSessionId: sessionId ?? followup.sessionId,
          isQueuedFollowup: true,
          recoveredOrigin,
          onDone: () => releaseFollowupId(followup.id),
        })
        if (started) {
          if (followup.interruptKind === 'hot_reload') {
            this.recordHotReloadDelta({ queuedFollowupCount: 1 })
          }
          continue
        }
      }
      this.host.store.deletePendingTurn(followup.id, 'interrupted')
      await this.notifyInterrupted(transport, followup, followup.intermediateSentCount ?? 0, '本轮执行因服务重启中断',
        notice => closePendingTurnOrphanCot(transport, followup, 'error', notice))
      if (followup.interruptKind === 'hot_reload') {
        this.recordHotReloadDelta({ failedCount: 1 })
      }
      releaseFollowupId(followup.id)
    }
  }

  private async recoverPendingTurnGroup(
    group: PendingTurnGroup,
    nowMs: number,
    hooks: RecoveryHooks = {},
  ): Promise<number> {
    // Only a shared runtime turn proves a merge. Queued follow-ups are separate inputs.
    const members = group.members.filter(member => this.isPendingRecovery(member)).map(member =>
      group.members.length > 1 && member.inboundMsg && !member.inboundMsg.mergedInput
        ? { ...member, inboundMsg: { ...member.inboundMsg, mergedInput: true as const } } : member,
    )
    if (members.length === 0) return 0

    const { surviving: survivingMembers, recalledCount } = this.filterRecalledMembers(members)
    if (survivingMembers.length === 0) return recalledCount

    const initialLead = survivingMembers.at(-1)!
    const transport = this.host.connections.getTransport(initialLead.botId)
    if (!transport) {
      return recalledCount + (await this.handleOfflinePendingGroup(initialLead, survivingMembers, nowMs))
    }

    for (const member of survivingMembers) {
      this.recoveringTurnIds.add(member.id)
    }
    this.host.onActivityChange?.()
    let handedOffToAsyncTask = false
    const releaseRecoveringIds = () => {
      for (const member of survivingMembers) {
        this.recoveringTurnIds.delete(member.id)
      }
      this.host.onActivityChange?.()
    }

    try {
      const bot = this.host.store.getBot(initialLead.botId)
      const groupConfig =
        typeof this.host.store.getEffectiveGroup === 'function'
          ? this.host.store.getEffectiveGroup(initialLead.botId, initialLead.chatId)
          : this.host.store.getGroup(initialLead.botId, initialLead.chatId)
      const pendingChatType =
        initialLead.inboundMsg?.chatType ?? (initialLead.trigger === 'p2p' ? 'p2p' : 'group')
      const disabledScope = this.registry.getDisabledScope(initialLead.botId, pendingChatType, initialLead.chatId)
      if (disabledScope) {
        return (
          recalledCount +
          (await this.cleanupDisabledPendingGroup(transport, survivingMembers, disabledScope))
        )
      }

      // 0. Reclaim a surviving live host agent (from seamless `workmate` hot-reload) if present.
      const liveAgent = initialLead.sessionId
        ? this.host.sessions.reclaimLiveAgent(initialLead.sessionId)
        : undefined

      // 1. Check whether the target turn already completed right before shutdown or during hot-reload swap.
      if (
        await this.tryDeliverAlreadyCompletedGroup({
          bot,
          transport,
          item: initialLead,
          survivingMembers,
          groupConfig,
          totalSentIntermediates: countIntermediates(survivingMembers),
        })
      ) {
        return recalledCount + survivingMembers.length
      }

      handedOffToAsyncTask = await this.resumeUnfinishedGroup({
        bot, transport, liveAgent, survivingMembers, groupConfig, nowMs, releaseRecoveringIds, hooks,
      })
      return recalledCount + survivingMembers.length
    } finally {
      if (!handedOffToAsyncTask) {
        releaseRecoveringIds()
        hooks.onPrimarySettled?.()
      }
    }
  }

  private async resumeUnfinishedGroup(input: {
    readonly bot: LarkBotConfig | undefined
    readonly transport: LarkBotTransport
    readonly liveAgent: import('@deepseek-ai/dsh-agent').Agent | undefined
    readonly survivingMembers: readonly LarkPendingTurn[]
    readonly groupConfig: LarkGroupConfig | undefined
    readonly nowMs: number
    readonly releaseRecoveringIds: () => void
    readonly hooks: RecoveryHooks
  }): Promise<boolean> {
    const { bot, transport, liveAgent, survivingMembers, groupConfig, nowMs, releaseRecoveringIds, hooks } = input
    // Recheck membership after every asynchronous lookup. A changed batch needs
    // fresh origin resolution so a recalled sender cannot delegate an identity.
    const pending = (member: LarkPendingTurn) => this.stillPending(member)
    let remaining = survivingMembers.filter(pending)
    let recoveredOrigin: BatchOriginHumanResolution | undefined
    while (remaining.length && !this.host.isDisposed()) {
      const lead = remaining.at(-1)!
      if (!bot?.enabled || !lead.inboundMsg ||
        (!liveAgent && !canAutoResumePendingTurn(lead, nowMs, { phase: 'startup' }))) break
      const origin = await this.resolveRecoveredOriginHuman({
        bot, transport, members: remaining, lead, groupConfig,
      })
      const current = remaining.filter(pending)
      if (current.length === remaining.length) {
        recoveredOrigin = origin
        break
      }
      remaining = current
    }
    const item = remaining.at(-1)
    if (!item || this.host.isDisposed()) return false
    const totalSentIntermediates = countIntermediates(remaining)

    // 2. Seamless live reattach to a surviving hot-reload agent.
    if (
      this.tryLaunchLiveReattachGroup({
        bot,
        transport,
        liveAgent,
        item,
        survivingMembers: remaining,
        groupConfig,
        totalSentIntermediates,
        nowMs,
        ...(recoveredOrigin ? { recoveredOrigin } : {}),
        releaseRecoveringIds,
        ...(hooks.onPrimarySlotAcquired ? { onSlotAcquired: hooks.onPrimarySlotAcquired } : {}),
        ...(hooks.onPrimarySettled ? { onSettledWithoutSlot: hooks.onPrimarySettled } : {}),
      })
    ) {
      return true
    }

    // 3. Fallback: automatically resume eligible interrupted turns by replaying into the existing session.
    if (bot?.enabled && !isQuestionReply(item.id) && canAutoResumePendingTurn(item, nowMs, { phase: 'startup' })) {
      const started = this.launchReplayRecoveryTask({
        bot,
        transport,
        item,
        peerItems: remaining.slice(0, -1),
        groupConfig,
        nowMs,
        ...(item.sessionId ? { forceSessionId: item.sessionId } : {}),
        ...(recoveredOrigin ? { recoveredOrigin } : {}),
        ...(hooks.onPrimarySlotAcquired ? { onTurnSlotAcquired: hooks.onPrimarySlotAcquired } : {}),
        onDone: () => {
          releaseRecoveringIds()
          hooks.onPrimarySettled?.()
        },
      })
      if (started) return true
    }

    await this.cleanupUnrecoverableGroup(transport, remaining, totalSentIntermediates)
    return false
  }

  // The pending row was claimed before closing progress. Its cancellation
  // must stay live until the last possible notification has been sent.
  private async notifyInterrupted(
    transport: LarkBotTransport, turn: LarkPendingTurn, intermediateSentCount: number,
    auditSummary: string, close: (notice: string) => Promise<unknown>,
  ) {
    const tracked = isPinnedApps(appsSource(turn)?.apps) ? this.trackRecoveredDelivery(turn) : undefined
    try {
      await close(auditSummary)
      if (tracked && (tracked.signal.aborted || this.registry.isAppsTurnRecalled(turn))) return
      await this.delivery.deliverInterruptedTurnCleanup({
        transport, turn, intermediateSentCount, auditSummary, replyText: auditSummary + '，可重新回复继续。',
      })
    } finally {
      tracked?.release()
    }
  }

  private async cleanupUnrecoverableGroup(
    transport: LarkBotTransport,
    remaining: readonly LarkPendingTurn[],
    totalSentIntermediates: number,
  ): Promise<void> {
    const item = remaining.at(-1)!
    for (const member of remaining) {
      this.host.store.deletePendingTurn(member.id, 'interrupted')
    }
    await this.notifyInterrupted(transport, item, totalSentIntermediates, '本轮执行因服务重启中断', async notice => {
      await Promise.all(remaining.map(member => closePendingTurnOrphanCot(transport, member, 'error', notice)))
      for (const peer of remaining.slice(0, -1)) {
        if (peer.reactionId) await transport.removeReaction(peer.messageId, peer.reactionId)
      }
    })
    if (item.interruptKind === 'hot_reload') {
      this.recordHotReloadDelta({
        failedCount: 1,
        detail: `会话 ${item.sessionId ?? item.messageId} 超过自动恢复窗口或不可恢复`,
      })
    }
  }

  private launchReplayRecoveryTask(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly item: LarkPendingTurn
    readonly peerItems?: readonly LarkPendingTurn[]
    readonly groupConfig: LarkGroupConfig | undefined
    readonly nowMs: number
    readonly forceSessionId?: string
    readonly isQueuedFollowup?: boolean
    readonly recoveredOrigin?: BatchOriginHumanResolution
    readonly onTurnSlotAcquired?: () => void
    readonly onDone?: () => void
  }): boolean {
    const {
      bot,
      transport,
      item,
      peerItems = [],
      groupConfig,
      nowMs,
      forceSessionId,
      isQueuedFollowup = false,
      recoveredOrigin,
      onTurnSlotAcquired,
      onDone,
    } = input
    const original = item.inboundMsg
    if (!original || isQuestionReply(item.id)) return false
    // A shutdown between two member snapshots can leave the only dispatch
    // receipt on a peer row that replay is about to remove.
    const immediateHandoff = persistedHandoff([item, ...peerItems.filter(peer => sameRecoveredReplyScope(item, peer))])
    const replayMsg = {
      ...original,
      ...(immediateHandoff && { immediateHandoff }),
      ...(this.host.store.pendingAppsSourceRecalled?.(item.id) && { appsSourceRecalled: true as const }),
    }
    const knownChatName =
      item.chatName ||
      (replayMsg.chatType === 'group'
        ? this.host.store.resolveChatName(bot.id, replayMsg.chatId)
        : undefined)
    const rawDecision = this.routing.resolveDecisionForMessage(
      bot,
      replayMsg,
      groupConfig,
      knownChatName,
      { recovering: [...peerItems, item] },
    )
    if (rawDecision.action !== 'agent') return false

    const targetSessionId = forceSessionId ?? item.sessionId
    const existingBinding =
      (targetSessionId
        ? this.host.store.listBindings().find((b) => b.sessionId === targetSessionId)
        : undefined) ?? this.host.store.getBinding(rawDecision.routeKey)
    const baseDecision = existingBinding
      ? resolveExistingBindingDecision(rawDecision, existingBinding)
      : rawDecision

    const mergedBatch = mergeReplayPendingBatch({
      item: { ...item, inboundMsg: replayMsg },
      peerItems,
      primaryDecision: baseDecision,
      resolvePeerDecision: (peerMsg) => {
        const peerRaw = this.routing.resolveDecisionForMessage(
          bot,
          peerMsg,
          groupConfig,
          knownChatName,
        )
        return peerRaw.action === 'agent' ? peerRaw : undefined
      },
    })
    const effectiveReplayMsg = mergedBatch.mergedMsg
    const decision = mergedBatch.mergedDecision
    if (peerItems.some(peer => isPinnedApps(peer.inboundMsg?.appsDelivery)) || (isPinnedApps(replayMsg.appsDelivery) &&
        (peerItems.length || !sameAppsRecipient(item, bot, effectiveReplayMsg, decision.replyMode)))) return false

    const isGracefulShutdown =
      item.interruptKind === 'graceful_shutdown' || item.interruptKind === 'hot_reload'
    const nextCrashAttempts = isGracefulShutdown
      ? (item.recoveryAttempts ?? 0)
      : (item.recoveryAttempts ?? 0) + 1
    const nextGracefulAttempts = isGracefulShutdown
      ? (item.gracefulRecoveryAttempts ?? 0) + 1
      : (item.gracefulRecoveryAttempts ?? 0)
    const totalAttempts = nextCrashAttempts + nextGracefulAttempts
    const traceId = item.traceId || createTraceId()

    let peerItemsCleaned = false
    const cleanupPeerItemsOnce = () => {
      if (peerItemsCleaned || peerItems.length === 0) return
      peerItemsCleaned = true
      for (const peer of peerItems) {
        if (!this.host.store.deletePendingTurn(peer.id)) continue
        if (peer.reactionId) {
          void transport.removeReaction(peer.messageId, peer.reactionId).catch(() => {
            // Best-effort reaction cleanup after replay batch takes over peer items.
          })
        }
        if (peer.cotId && peer.cotMessageId) {
          void closePendingTurnOrphanCot(transport, peer, 'done', '服务重启后正在自动恢复执行')
        }
      }
    }
    if (item.cotId && item.cotMessageId) {
      void closePendingTurnOrphanCot(transport, item, 'done', '服务重启后正在自动恢复执行')
    }
    const batchOrigin =
      recoveredOrigin ??
      resolveBatchOriginHuman(
        [...peerItems, item].map((m) => m.originHuman),
        (origin) =>
          this.host.identity?.resolveCanonicalMemberId({
            botId: bot.id,
            ...(origin.openId ? { openId: origin.openId } : {}),
            ...(origin.unionId ? { unionId: origin.unionId } : {}),
          }).unionId,
      )
    const effectiveOriginHuman = batchOrigin.conflict ? undefined : batchOrigin.originHuman

    const {
      cotId: _staleCotId,
      cotMessageId: _staleCotMsgId,
      pendingHandoff: _staleHandoff,
      ...cleanItem
    } = item
    this.host.store.upsertPendingTurn({
      ...cleanItem,
      inboundMsg: replayMsg,
      ...(effectiveOriginHuman ? { originHuman: effectiveOriginHuman } : {}),
      status: 'recovering',
      recoveryAttempts: nextCrashAttempts,
      gracefulRecoveryAttempts: nextGracefulAttempts,
      lastActivityAtMs: nowMs,
      updatedAtMs: nowMs,
    })
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: item.chatId,
      ...(knownChatName ? { chatName: knownChatName } : {}),
      routeKey: decision.routeKey,
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      traceId,
      kind: 'lifecycle',
      summary: isQueuedFollowup
        ? '重载后已按原顺序重新入队等待中的追问消息'
        : `服务重启后自动恢复处理中消息（第 ${totalAttempts} 次恢复）`,
    })

    const isHotReloadPrimary = item.interruptKind === 'hot_reload' && !isQueuedFollowup
    let reportedAcquisition = false
    const task = this.runReplayTurn(
      bot,
      transport,
      effectiveReplayMsg,
      decision,
      groupConfig,
      traceId,
      {
        pendingTurnId: item.id,
        admissions: this.host.topics?.captureAdmissions?.([item, ...peerItems]),
        mergedInput: replayMsg.mergedInput,
        replayMentionIds: decision.trigger === 'active-thread' ? replayMentionIds(item, peerItems) : undefined,
        appsDelivery: replayMsg.appsDelivery ??
          peerItems.find(peer => peer.inboundMsg?.appsDelivery)?.inboundMsg?.appsDelivery,
        ...(item.reactionId ? { existingReactionId: item.reactionId } : {}),
        ...(targetSessionId ? { previousSessionId: targetSessionId } : {}),
        ...(targetSessionId ? { forceResumeSessionId: targetSessionId } : {}),
        recoveryAttempts: nextCrashAttempts,
        gracefulRecoveryAttempts: nextGracefulAttempts,
        totalRecoveryAttempts: totalAttempts,
        previousIntermediateSentCount: mergedBatch.totalIntermediateSentCount,
        ...(mergedBatch.handoffTurns.length > 0 ? { handoffTurns: mergedBatch.handoffTurns } : {}),
        ...(mergedBatch.extraImageTargets.length > 0
          ? { extraImageTargets: mergedBatch.extraImageTargets }
          : {}),
        ...(batchOrigin.conflict ? { originHumanConflict: true } : {}),
        ...(mergedBatch.batchSourceMsgs.length > 1
          ? { batchSourceMsgs: mergedBatch.batchSourceMsgs }
          : {}),
        ...(mergedBatch.peerCollabFinalRound ? { peerCollabFinalRound: true } : {}),
        ...(item.peerCollabHopIndex !== undefined
          ? { peerCollabHopIndex: item.peerCollabHopIndex }
          : {}),
        startedAtMs: item.startedAtMs,
        onTurnSlotAcquired: () => {
          cleanupPeerItemsOnce()
          onTurnSlotAcquired?.()
        },
        ...(isHotReloadPrimary
          ? {
              onSessionAcquired: ({ previousSessionId, acquiredSessionId, isNew }) => {
                if (reportedAcquisition) return
                reportedAcquisition = true
                const stayedOnSameSession =
                  !isNew && (!previousSessionId || acquiredSessionId === previousSessionId)
                if (stayedOnSameSession) {
                  this.recordHotReloadDelta({ resumedSameSessionCount: 1 })
                } else {
                  this.recordHotReloadDelta({
                    fallbackNewSessionCount: 1,
                    detail: `原会话 ${previousSessionId ?? 'unknown'} 未能直接恢复，已降级新建 ${acquiredSessionId}`,
                  })
                }
              },
            }
          : {}),
      },
      effectiveOriginHuman,
    )
      .catch((err) => {
        if (isHotReloadPrimary && !reportedAcquisition) {
          reportedAcquisition = true
          this.recordHotReloadDelta({
            failedCount: 1,
            detail: `会话 ${targetSessionId ?? item.messageId} 恢复失败：${err instanceof Error ? err.message : String(err)}`,
          })
        }
        this.host.ctx.logger.warn(
          `[workmate][bot=${bot.id}][msg=${item.messageId}] auto-resume failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
      .finally(() => {
        if (!this.host.isDisposed() && !this.host.shutdownSignal.aborted) {
          cleanupPeerItemsOnce()
        }
        this.recoveryTasks.delete(task)
        onDone?.()
      })
    this.recoveryTasks.add(task)
    return true
  }
}
