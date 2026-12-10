import type { Session } from '@deepseek-ai/dsh-session'
import {
  describeWorkdayReason,
  inspectWorkday,
  isNonWorkday,
  isSilentReplySentinel,
  normalizeReplyText,
} from '@workmate/channel-lark'
import type { ScheduleDeliveryHost, ScheduleEntryLike } from '../schedule-notifier.js'
import type { TurnFinalReplyTracker } from '../turn-runner.js'
import type {
  LarkScheduleBinding,
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleOriginHint,
  LarkScheduleTarget,
} from '../types.js'

export interface ActiveScheduleTurn {
  readonly sessionId: string
  readonly turn: number
  readonly messageId: string
  readonly replyTracker: TurnFinalReplyTracker
  readonly startedMs: number
  sentMidTurnCount: number
  fallbackStandaloneText?: string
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
  if (ctx.isStopped()) return
  const entry = await ctx.findMatchingSchedule(turn.messageId, session.id)
  if (!entry || ctx.isStopped()) return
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
  } = input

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

export async function finalizeScheduledTurn(
  ctx: ScheduleTurnDeliveryContext,
  session: Session,
  turn: ActiveScheduleTurn,
  errorMessage?: string,
): Promise<void> {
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
  const latencyMs = Date.now() - turn.startedMs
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
    try {
      await ctx.host.sendScheduleMessage({
        botId: target.botId,
        chatId: target.chatId,
        deliveryMode,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        scheduleTitle: entry.title,
        markdown,
        isError,
        sessionId: session.id,
      })
      ctx.host.store.recordMetric({
        botId: target.botId,
        chatId: target.chatId,
        sessionId: session.id,
        trigger: 'schedule',
        ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
        kind: isError ? 'error' : 'replied',
        latencyMs,
      })
      ctx.host.store.recordEvent({
        botId: target.botId,
        chatId: target.chatId,
        sessionId: session.id,
        durationMs: latencyMs,
        kind: isError ? 'error' : 'reply',
        summary: auditSummary,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      ctx.host.ctx.logger.error(`[workmate] schedule notify failed (${entry.title}): ${msg}`)
      ctx.host.store.recordEvent({
        botId: target.botId,
        chatId: target.chatId,
        sessionId: session.id,
        kind: 'error',
        summary: `自动化任务「${entry.title}」推送失败：${msg}`,
      })
    }
  }
}
