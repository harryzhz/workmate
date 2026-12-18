import type { Session } from '@deepseek-ai/dsh-session'
import {
  describeWorkdayReason,
  inspectWorkday,
  isNonWorkday,
  isSilentReplySentinel,
  normalizeReplyText,
} from '@workmate/channel-lark'
import { resolveScheduledDelegatedOriginHuman } from '../identity/schedule-delegation.js'
import { inferErrorCodeFromSummary } from '../observability-event-parsers.js'
import type { PendingPeerHandoff } from '../peer/types.js'
import type {
  ScheduleDeliveryHost,
  ScheduleEntryLike,
  SentScheduleMessageRef,
} from '../schedule-notifier.js'
import type { TurnFinalReplyTracker } from '../turn-runner.js'
import type {
  LarkScheduleBinding,
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleOriginHint,
  LarkScheduleTarget,
} from '../types.js'

export interface StagedSchedulePeerHandoff {
  readonly botId: string
  readonly chatId: string
  readonly pending: PendingPeerHandoff
}

export interface ActiveScheduleTurn {
  readonly sessionId: string
  readonly turn: number
  readonly messageId: string
  readonly replyTracker: TurnFinalReplyTracker
  readonly startedMs: number
  sentMidTurnCount: number
  fallbackStandaloneText?: string
  pendingHandoff?: StagedSchedulePeerHandoff
  silencedByControl?: boolean
  silenceReason?: string
}

export interface ScheduleTurnDeliveryContext {
  readonly host: ScheduleDeliveryHost
  readonly isStopped: () => boolean
  readonly findMatchingSchedule: (
    messageId: string,
    sessionId: string,
  ) => Promise<ScheduleEntryLike | undefined>
  readonly resolveInferredOrigin: (
    entry: ScheduleEntryLike,
  ) => Promise<LarkScheduleOriginHint | undefined>
  readonly attachScheduledSessionWorkspace: (
    session: Session,
    primaryTarget: LarkScheduleTarget | undefined,
    inferredOrigin: LarkScheduleOriginHint | undefined,
  ) => Promise<void>
  readonly maybeTitleScheduleSession: (session: Session, scheduleTitle: string) => void
}

function resolveDeliveryTargets(
  explicit: LarkScheduleBinding | undefined,
  inferredOrigin: LarkScheduleOriginHint | undefined,
): readonly LarkScheduleTarget[] {
  if (explicit && explicit.targets.length > 0) return explicit.targets
  if (inferredOrigin) return [{ botId: inferredOrigin.botId, chatId: inferredOrigin.chatId }]
  return []
}

function resolveDeliveryMode(
  entry: ScheduleEntryLike,
  explicit: LarkScheduleBinding | undefined,
): LarkScheduleDeliveryMode {
  return explicit?.deliveryMode ?? (entry.kind === 'after' || entry.kind === 'at' ? 'thread' : 'chat')
}

function resolveReplyAnchorForTarget(
  deliveryMode: LarkScheduleDeliveryMode,
  inferredOrigin: LarkScheduleOriginHint | undefined,
  target: LarkScheduleTarget,
): string | undefined {
  return deliveryMode === 'thread' &&
    inferredOrigin?.botId === target.botId &&
    inferredOrigin.chatId === target.chatId
    ? inferredOrigin.replyToMessageId
    : undefined
}

export async function deliverIntermediateScheduledStep(
  ctx: ScheduleTurnDeliveryContext,
  session: Session,
  turn: ActiveScheduleTurn,
  stepText: string,
  kind: 'intermediate' | 'standalone',
): Promise<void> {
  if (ctx.isStopped() || turn.silencedByControl) return
  const entry = await ctx.findMatchingSchedule(turn.messageId, session.id)
  if (!entry || ctx.isStopped() || turn.silencedByControl) return
  const explicit = ctx.host.store.getScheduleBinding(entry.id)
  if (explicit && !explicit.enabled) return
  if (!explicit?.sendIntermediateMessages) {
    if (kind === 'standalone') {
      const cleanFallback = normalizeReplyText(stepText, { allowSilentSentinel: true })
      if (cleanFallback) {
        turn.fallbackStandaloneText = cleanFallback
      }
    }
    return
  }
  if (explicit.notifyOn === 'error_only') return
  if (explicit.skipNonWorkdays && isNonWorkday(new Date())) return
  const cleanStep = normalizeReplyText(stepText, { allowSilentSentinel: true })
  if (!cleanStep) return

  const inferredOrigin = await ctx.resolveInferredOrigin(entry)
  const targets = resolveDeliveryTargets(explicit, inferredOrigin)
  if (targets.length === 0) return

  const deliveryMode = resolveDeliveryMode(entry, explicit)
  let deliveredCount = 0
  let lastError: unknown
  for (const target of targets) {
    const replyToMessageId = resolveReplyAnchorForTarget(deliveryMode, inferredOrigin, target)
    try {
      await ctx.host.sendScheduleMessage({
        botId: target.botId,
        chatId: target.chatId,
        deliveryMode,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        scheduleTitle: entry.title,
        markdown: cleanStep,
        isError: false,
        isIntermediate: true,
        sessionId: session.id,
      })
      turn.sentMidTurnCount += 1
      deliveredCount += 1
    } catch (err) {
      lastError = err
      const msg = err instanceof Error ? err.message : String(err)
      ctx.host.ctx.logger.warn(
        `[workmate] intermediate schedule step notify failed (${entry.title}): ${msg}`,
      )
    }
  }
  if (kind === 'standalone' && deliveredCount === 0 && lastError) {
    throw lastError
  }
}

async function shouldSkipNonErrorDelivery(input: {
  readonly ctx: ScheduleTurnDeliveryContext
  readonly session: Session
  readonly entry: ScheduleEntryLike
  readonly explicit: LarkScheduleBinding | undefined
  readonly primaryTarget: LarkScheduleTarget
  readonly notifyOn: LarkScheduleNotifyOn
  readonly schedulePreset: string | undefined
  readonly replyText: string
  readonly sentMidTurnCount: number
  readonly latencyMs: number
  readonly silencedByControl?: boolean
  readonly silenceReason?: string
}): Promise<boolean> {
  const {
    ctx,
    session,
    entry,
    explicit,
    primaryTarget,
    notifyOn,
    schedulePreset,
    replyText,
    sentMidTurnCount,
    latencyMs,
    silencedByControl,
    silenceReason,
  } = input

  if (silencedByControl) {
    ctx.host.store.recordMetric({
      botId: primaryTarget.botId,
      chatId: primaryTarget.chatId,
      sessionId: session.id,
      trigger: 'schedule',
      ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
      silenceSource: 'control',
      kind: 'silent_skip',
      latencyMs,
    })
    ctx.host.store.recordEvent({
      botId: primaryTarget.botId,
      chatId: primaryTarget.chatId,
      sessionId: session.id,
      durationMs: latencyMs,
      kind: 'silent_skip',
      summary: silenceReason
        ? `自动化任务「${entry.title}」工具显式静默：${silenceReason}`
        : `自动化任务「${entry.title}」工具显式静默，已跳过通知`,
    })
    if (entry.target.kind === 'new') {
      await ctx.host.workspaces.archiveSession(session.id)
    }
    return true
  }

  if (explicit?.skipNonWorkdays) {
    const dayInfo = inspectWorkday(new Date())
    if (dayInfo.isNonWorkday) {
      ctx.host.store.recordMetric({
        botId: primaryTarget.botId,
        chatId: primaryTarget.chatId,
        sessionId: session.id,
        trigger: 'schedule',
        ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
        kind: 'silent_skip',
      })
      ctx.host.store.recordEvent({
        botId: primaryTarget.botId,
        chatId: primaryTarget.chatId,
        sessionId: session.id,
        durationMs: latencyMs,
        kind: 'silent_skip',
        summary: `自动化任务「${entry.title}」命中非工作日免打扰（${describeWorkdayReason(dayInfo)}），已静默跳过通知`,
      })
      if (entry.target.kind === 'new') {
        await ctx.host.workspaces.archiveSession(session.id)
      }
      return true
    }
  }
  if (notifyOn === 'error_only') return true
  if (replyText.length === 0 && sentMidTurnCount > 0) return true
  if (notifyOn === 'non_empty' && replyText.length === 0) {
    ctx.host.store.recordMetric({
      botId: primaryTarget.botId,
      chatId: primaryTarget.chatId,
      sessionId: session.id,
      trigger: 'schedule',
      ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
      kind: 'silent_skip',
    })
    ctx.host.store.recordEvent({
      botId: primaryTarget.botId,
      chatId: primaryTarget.chatId,
      sessionId: session.id,
      durationMs: latencyMs,
      kind: 'silent_skip',
      summary: `自动化任务「${entry.title}」输出为空，已静默`,
    })
    if (entry.target.kind === 'new') {
      await ctx.host.workspaces.archiveSession(session.id)
    }
    return true
  }
  return false
}

function buildFinalAuditSummary(
  title: string,
  isError: boolean,
  errorMessage?: string,
): string {
  if (!isError) return `自动化任务「${title}」已推送通知`
  const compactError = (errorMessage ?? '').replace(/\s+/g, ' ').trim().slice(0, 180)
  return compactError
    ? `自动化任务「${title}」执行异常（已推送异常通知）：${compactError}`
    : `自动化任务「${title}」执行异常（已推送异常通知）`
}

async function dispatchStagedScheduleHandoff(input: {
  readonly ctx: ScheduleTurnDeliveryContext
  readonly target: LarkScheduleTarget
  readonly deliveryMode: LarkScheduleDeliveryMode
  readonly replyToMessageId?: string
  readonly sentRef?: SentScheduleMessageRef
  readonly sessionId: string
  readonly markdown: string
  readonly scheduleTitle: string
  readonly handoff: StagedSchedulePeerHandoff
  readonly explicit?: LarkScheduleBinding
}): Promise<void> {
  const {
    ctx,
    target,
    deliveryMode,
    replyToMessageId,
    sentRef,
    sessionId,
    markdown,
    scheduleTitle,
    handoff,
    explicit,
  } = input
  if (ctx.isStopped() || !ctx.host.peerCollab?.dispatchScheduledHandoff) return
  const originHuman = resolveScheduledDelegatedOriginHuman({
    delegateCreatorIdentity: explicit?.delegateCreatorIdentity,
    runAsUnionId: explicit?.runAsUnionId,
    creatorUnionId: explicit?.createdByUnionId,
    creatorName: explicit?.createdByName,
    ...(ctx.host.findIdentityMember
      ? { findMember: (key: string) => ctx.host.findIdentityMember?.(key) }
      : {}),
  })
  try {
    await ctx.host.peerCollab.dispatchScheduledHandoff({
      botId: target.botId,
      chatId: target.chatId,
      deliveryMode,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(sentRef ? { sentReply: sentRef } : {}),
      sessionId,
      replyText: markdown,
      pending: handoff.pending,
      ...(originHuman ? { originHuman } : {}),
    })
  } catch (err) {
    // Handoff error is already recorded by PeerCollabService; never fail the settled schedule card delivery.
    ctx.host.ctx.logger.warn(
      `[workmate] schedule turn-end staged handoff failed (${scheduleTitle}): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

async function deliverFinalScheduleTarget(input: {
  readonly ctx: ScheduleTurnDeliveryContext
  readonly target: LarkScheduleTarget
  readonly entry: ScheduleEntryLike
  readonly deliveryMode: LarkScheduleDeliveryMode
  readonly replyToMessageId?: string
  readonly markdown: string
  readonly isError: boolean
  readonly sessionId: string
  readonly schedulePreset?: string
  readonly latencyMs: number
  readonly auditSummary: string
  readonly stagedHandoff?: StagedSchedulePeerHandoff
  readonly explicit?: LarkScheduleBinding
}): Promise<boolean> {
  const {
    ctx,
    target,
    entry,
    deliveryMode,
    replyToMessageId,
    markdown,
    isError,
    sessionId,
    schedulePreset,
    latencyMs,
    auditSummary,
    stagedHandoff,
    explicit,
  } = input
  let sentRef: SentScheduleMessageRef | undefined
  try {
    sentRef = (await ctx.host.sendScheduleMessage({
      botId: target.botId,
      chatId: target.chatId,
      deliveryMode,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      scheduleTitle: entry.title,
      markdown,
      isError,
      sessionId,
    })) ?? undefined
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const deliveryErrorSummary = `自动化任务「${entry.title}」推送失败：${msg}`
    ctx.host.ctx.logger.error(`[workmate] schedule notify failed (${entry.title}): ${msg}`)
    ctx.host.store.recordMetric({
      botId: target.botId,
      chatId: target.chatId,
      sessionId,
      trigger: 'schedule',
      ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
      errorCode: inferErrorCodeFromSummary(deliveryErrorSummary),
      errorSummary: deliveryErrorSummary,
      kind: 'error',
      latencyMs,
    })
    ctx.host.store.recordEvent({
      botId: target.botId,
      chatId: target.chatId,
      sessionId,
      durationMs: latencyMs,
      kind: 'error',
      summary: deliveryErrorSummary,
    })
    return false
  }

  ctx.host.store.recordMetric({
    botId: target.botId,
    chatId: target.chatId,
    sessionId,
    trigger: 'schedule',
    ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
    ...(isError
      ? {
          errorCode: inferErrorCodeFromSummary(auditSummary),
          errorSummary: auditSummary,
        }
      : {}),
    kind: isError ? 'error' : 'replied',
    latencyMs,
  })
  ctx.host.store.recordEvent({
    botId: target.botId,
    chatId: target.chatId,
    sessionId,
    durationMs: latencyMs,
    kind: isError ? 'error' : 'reply',
    summary: auditSummary,
  })

  if (!isError && stagedHandoff) {
    await dispatchStagedScheduleHandoff({
      ctx,
      target,
      deliveryMode,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(sentRef ? { sentRef } : {}),
      sessionId,
      markdown,
      scheduleTitle: entry.title,
      handoff: stagedHandoff,
      ...(explicit ? { explicit } : {}),
    })
    return true
  }
  return false
}

export async function finalizeScheduledTurn(
  ctx: ScheduleTurnDeliveryContext,
  session: Session,
  turn: ActiveScheduleTurn,
  errorMessage?: string,
): Promise<void> {
  let stagedHandoff = turn.pendingHandoff
  turn.pendingHandoff = undefined

  if (ctx.isStopped()) return
  await turn.replyTracker.flush()
  if (ctx.isStopped()) return

  const entry = await ctx.findMatchingSchedule(turn.messageId, turn.sessionId)
  if (!entry || ctx.isStopped()) return

  const inferredOrigin = await ctx.resolveInferredOrigin(entry)
  if (ctx.isStopped()) return
  const explicit = ctx.host.store.getScheduleBinding(entry.id)
  if (explicit && !explicit.enabled) return

  const targets = resolveDeliveryTargets(explicit, inferredOrigin)
  if (targets.length === 0) return

  const notifyOn: LarkScheduleNotifyOn = explicit?.notifyOn ?? 'non_empty'
  const deliveryMode = resolveDeliveryMode(entry, explicit)
  const primaryTarget = targets[0]!
  await ctx.attachScheduledSessionWorkspace(session, primaryTarget, inferredOrigin)
  if (ctx.isStopped()) return
  ctx.maybeTitleScheduleSession(session, entry.title)

  const rawTerminal = turn.replyTracker.result()
  const terminalText = normalizeReplyText(rawTerminal, { allowSilentSentinel: true })
  const replyText =
    terminalText ||
    (turn.sentMidTurnCount === 0 && !isSilentReplySentinel(rawTerminal)
      ? (turn.fallbackStandaloneText ?? '')
      : '')
  const isError = Boolean(errorMessage)
  const latencyMs = Math.max(0, Date.now() - turn.startedMs)
  const schedulePreset =
    (entry.target.kind !== 'session' ? entry.target.create?.agentPreset : undefined) ||
    session.header?.agentPreset ||
    undefined

  if (
    !isError &&
    (await shouldSkipNonErrorDelivery({
      ctx,
      session,
      entry,
      explicit,
      primaryTarget,
      notifyOn,
      schedulePreset,
      replyText,
      sentMidTurnCount: turn.sentMidTurnCount,
      latencyMs,
      ...(turn.silencedByControl ? { silencedByControl: true } : {}),
      ...(turn.silenceReason ? { silenceReason: turn.silenceReason } : {}),
    }))
  ) {
    return
  }

  const markdown = isError
    ? `**执行异常**：${errorMessage}${replyText ? `\n\n${replyText}` : ''}`
    : replyText || '（已完成执行，无文本输出）'
  const auditSummary = buildFinalAuditSummary(entry.title, isError, errorMessage)

  for (const target of targets) {
    const replyToMessageId = resolveReplyAnchorForTarget(deliveryMode, inferredOrigin, target)
    const matchedHandoff =
      !isError &&
      stagedHandoff &&
      stagedHandoff.botId === target.botId &&
      stagedHandoff.chatId === target.chatId
        ? stagedHandoff
        : undefined
    const dispatched = await deliverFinalScheduleTarget({
      ctx,
      target,
      entry,
      deliveryMode,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      markdown,
      isError,
      sessionId: session.id,
      ...(schedulePreset ? { schedulePreset } : {}),
      latencyMs,
      auditSummary,
      ...(matchedHandoff ? { stagedHandoff: matchedHandoff } : {}),
      ...(explicit ? { explicit } : {}),
    })
    if (dispatched) {
      stagedHandoff = undefined
    }
  }
}
