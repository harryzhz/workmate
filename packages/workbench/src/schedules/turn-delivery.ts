import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isSilentReplySentinel, normalizeReplyText } from '@workmate/channel-lark'
import type { PendingPeerHandoff } from '../peer/types.js'
import { TurnFinalReplyTracker } from '../turn-runner.js'
import type { LarkScheduleTarget } from '../types.js'
import type { ScheduleCrudService } from './crud-service.js'
import type { SchedulePromptInjector } from './prompt-injector.js'
import {
  deliverIntermediateScheduledStep,
  finalizeScheduledTurn,
  type ActiveScheduleTurn,
  type ScheduleTurnDeliveryContext,
} from './turn-finalizer.js'
import type {
  ScheduleDeliveryHost,
  ScheduleSilenceTurnResult,
  ScheduleStagePendingHandoffResult,
} from './types.js'

export interface ScheduleTurnDeliveryCoordinatorDeps {
  readonly host: ScheduleDeliveryHost
  readonly promptInjector: SchedulePromptInjector
  readonly crud: ScheduleCrudService
  readonly isStopped: () => boolean
  readonly runBackground: (label: string, task: () => Promise<void>) => void
}

/**
 * Tracks active scheduled turns from `session/event`, coordinates mid-turn and final
 * card delivery via `turn-finalizer.ts`, and enforces silence / Turn-End handoff guards.
 */
export class ScheduleTurnDeliveryCoordinator {
  private readonly activeTurns = new Map<string, ActiveScheduleTurn>()
  private readonly currentTurnBySession = new Map<string, number>()

  constructor(private readonly deps: ScheduleTurnDeliveryCoordinatorDeps) {}

  private get host(): ScheduleDeliveryHost {
    return this.deps.host
  }

  private get promptInjector(): SchedulePromptInjector {
    return this.deps.promptInjector
  }

  clear(): void {
    this.activeTurns.clear()
    this.currentTurnBySession.clear()
  }

  hasActiveTurn(sessionId: string): boolean {
    if (this.deps.isStopped()) return false
    const sid = sessionId.trim()
    if (!sid) return false
    return Boolean(this.findActiveTurnForSession(sid))
  }

  isSessionTurnSilenced(sessionId: string): boolean {
    if (this.deps.isStopped()) return false
    const sid = sessionId.trim()
    if (!sid) return false
    return Boolean(this.findActiveTurnForSession(sid)?.silencedByControl)
  }

  markSessionTurnSilent(
    sessionId: string,
    reason?: string,
    options?: { readonly force?: boolean },
  ): ScheduleSilenceTurnResult {
    if (this.deps.isStopped()) return { matched: false }
    const sid = sessionId.trim()
    if (!sid) return { matched: false }
    const activeTurn = this.findActiveTurnForSession(sid)
    if (!activeTurn) return { matched: false }

    if (!options?.force && activeTurn.sentMidTurnCount === 0) {
      const terminalText = normalizeReplyText(activeTurn.replyTracker.result(), {
        allowSilentSentinel: true,
      })
      const unsentReplyText = terminalText || activeTurn.fallbackStandaloneText?.trim() || ''
      if (unsentReplyText) {
        return {
          matched: true,
          silenced: false,
          blockedByUnsentReply: true,
          unsentReplyText,
        }
      }
    }

    activeTurn.silencedByControl = true
    const trimmedReason = reason?.trim()
    activeTurn.silenceReason = trimmedReason || undefined
    activeTurn.pendingHandoff = undefined
    return { matched: true, silenced: true }
  }

  stagePendingHandoff(
    sessionId: string,
    input: {
      readonly botId: string
      readonly chatId: string
      readonly handoff: PendingPeerHandoff
    },
  ): ScheduleStagePendingHandoffResult {
    if (this.deps.isStopped()) return { status: 'not_active' }
    const sid = sessionId.trim()
    if (!sid) return { status: 'not_active' }

    const activeTurn = this.findActiveTurnForSession(sid)
    if (!activeTurn) return { status: 'not_active' }
    if (activeTurn.silencedByControl) {
      return {
        status: 'rejected',
        code: 'schedule_turn_silenced',
        reason: '当前定时任务轮次已通过 workmate silence 标记静默，禁止再暂存交棒',
        httpStatus: 409,
      }
    }

    const rejection = this.validateHandoffTargetForSession(sid, input.botId, input.chatId)
    if (rejection) return rejection

    const hadPrevious = Boolean(activeTurn.pendingHandoff)
    activeTurn.pendingHandoff = {
      botId: input.botId.trim(),
      chatId: input.chatId.trim(),
      pending: input.handoff,
    }
    return {
      status: 'staged',
      ...(hadPrevious ? { replacedPrevious: true } : {}),
    }
  }

  onSessionEvent(session: Session, event: SessionEvent): void {
    const sid = session.id
    if (event.type === 'turn/start') {
      this.currentTurnBySession.set(sid, event.data.turn)
      return
    }
    if (event.type === 'user/message') {
      const source = (event.data as { source?: { kind?: string }; id?: string }).source
      const messageId = (event.data as { id?: string }).id
      const turn = this.currentTurnBySession.get(sid)
      if (source?.kind === 'schedule' && messageId && turn !== undefined) {
        const activeTurn: ActiveScheduleTurn = {
          sessionId: sid,
          turn,
          messageId,
          replyTracker: new TurnFinalReplyTracker({
            onIntermediate: (stepText) =>
              this.deliverStep(session, activeTurn, stepText, 'intermediate'),
            onStandaloneReply: (stepText) =>
              this.deliverStep(session, activeTurn, stepText, 'standalone'),
          }),
          startedMs: Date.now(),
          sentMidTurnCount: 0,
        }
        this.activeTurns.set(`${sid}:${turn}`, activeTurn)
        void this.attachScheduledSessionEarly(session, messageId).catch(() => {})
      }
      return
    }
    if (
      event.type === 'assistant/message' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result'
    ) {
      const turnNum = (event.data as { turn?: number }).turn
      if (turnNum === undefined) return
      const active = this.activeTurns.get(`${sid}:${turnNum}`)
      if (!active) return
      const prevTerminal = normalizeReplyText(active.replyTracker.result(), {
        allowSilentSentinel: true,
      })
      active.replyTracker.onEvent(event)
      const nextRaw = active.replyTracker.result()
      const nextTerminal = normalizeReplyText(nextRaw, { allowSilentSentinel: true })
      if (
        prevTerminal &&
        !nextTerminal &&
        !isSilentReplySentinel(nextRaw) &&
        active.sentMidTurnCount === 0 &&
        !this.promptInjector.getActiveSessionContext(sid)?.sendIntermediateMessages
      ) {
        active.fallbackStandaloneText = prevTerminal
      }
      return
    }
    if (event.type === 'turn/end') {
      if (this.currentTurnBySession.get(sid) === event.data.turn) {
        this.currentTurnBySession.delete(sid)
      }
      const key = `${sid}:${event.data.turn}`
      const active = this.activeTurns.get(key)
      if (!active) return
      this.activeTurns.delete(key)
      const reasonKind = event.data.reason.kind
      if (
        reasonKind === 'aborted' ||
        reasonKind === 'interrupted' ||
        reasonKind === 'blocked' ||
        reasonKind === 'forked'
      ) {
        active.pendingHandoff = undefined
        return
      }
      const errorMessage =
        reasonKind === 'error'
          ? event.data.reason.error.message || '自动化任务执行失败'
          : undefined
      this.deps.runBackground('schedule turn finalization', () =>
        finalizeScheduledTurn(this.createTurnDeliveryContext(), session, active, errorMessage),
      )
    }
  }

  private findActiveTurnForSession(sessionId: string): ActiveScheduleTurn | undefined {
    const currentTurn = this.currentTurnBySession.get(sessionId)
    if (currentTurn !== undefined) {
      const direct = this.activeTurns.get(`${sessionId}:${currentTurn}`)
      if (direct) return direct
    }
    let latest: ActiveScheduleTurn | undefined
    for (const turn of this.activeTurns.values()) {
      if (turn.sessionId !== sessionId) continue
      if (
        !latest ||
        turn.startedMs > latest.startedMs ||
        (turn.startedMs === latest.startedMs && turn.turn > latest.turn)
      ) {
        latest = turn
      }
    }
    return latest
  }

  private validateHandoffTargetForSession(
    sessionId: string,
    botId: string,
    chatId: string,
  ): Extract<ScheduleStagePendingHandoffResult, { readonly status: 'rejected' }> | undefined {
    const cleanBotId = botId.trim()
    const cleanChatId = chatId.trim()
    if (!cleanBotId || !cleanChatId) {
      return {
        status: 'rejected',
        code: 'schedule_handoff_target_mismatch',
        reason: '缺少有效的定时任务目标 botId 或 chatId，已拒绝暂存交棒',
        httpStatus: 403,
      }
    }

    const rawSessionCtx = this.promptInjector.activeSessionContexts.get(sessionId)
    if (rawSessionCtx) {
      const liveExplicit = this.host.store.getScheduleBinding(rawSessionCtx.scheduleId)
      if (liveExplicit && !liveExplicit.enabled) {
        return {
          status: 'rejected',
          code: 'schedule_handoff_disabled',
          reason: '当前定时任务的飞书通知绑定已关闭，禁止暂存交棒',
          httpStatus: 403,
        }
      }
      const effectiveTargets =
        liveExplicit && liveExplicit.targets.length > 0 ? liveExplicit.targets : rawSessionCtx.targets
      return this.matchAllowedHandoffTarget(effectiveTargets, cleanBotId, cleanChatId)
    }

    const scheduleId = this.promptInjector.sessionScheduleIds.get(sessionId)
    if (scheduleId) {
      const explicit = this.host.store.getScheduleBinding(scheduleId)
      if (explicit && !explicit.enabled) {
        return {
          status: 'rejected',
          code: 'schedule_handoff_disabled',
          reason: '当前定时任务的飞书通知绑定已关闭，禁止暂存交棒',
          httpStatus: 403,
        }
      }
      const inferred = this.promptInjector.inferredOriginById.get(scheduleId)
      const knownTargets: readonly LarkScheduleTarget[] =
        explicit && explicit.targets.length > 0
          ? explicit.targets
          : inferred
            ? [
                {
                  botId: inferred.botId,
                  chatId: inferred.chatId,
                  ...(inferred.chatType ? { chatType: inferred.chatType } : {}),
                },
              ]
            : []
      if (knownTargets.length === 0) {
        return {
          status: 'rejected',
          code: 'schedule_handoff_disabled',
          reason: '当前定时任务未绑定有效的飞书群聊通知目标，禁止暂存交棒',
          httpStatus: 403,
        }
      }
      return this.matchAllowedHandoffTarget(knownTargets, cleanBotId, cleanChatId)
    }

    return {
      status: 'rejected',
      code: 'schedule_handoff_target_mismatch',
      reason: '无法确认当前定时任务的绑定群聊归属，已按 fail-closed 原则拒绝暂存交棒',
      httpStatus: 403,
    }
  }

  private matchAllowedHandoffTarget(
    targets: readonly LarkScheduleTarget[],
    botId: string,
    chatId: string,
  ): Extract<ScheduleStagePendingHandoffResult, { readonly status: 'rejected' }> | undefined {
    const matched = targets.find((t) => t.botId === botId && t.chatId === chatId)
    if (!matched) {
      return {
        status: 'rejected',
        code: 'schedule_handoff_target_mismatch',
        reason: '目标群聊或智能体不属于当前定时任务的绑定范围，已拒绝暂存交棒',
        httpStatus: 403,
      }
    }
    if (this.promptInjector.isTargetP2p(matched)) {
      return {
        status: 'rejected',
        code: 'schedule_handoff_p2p_forbidden',
        reason: '私聊（P2P）定时任务不支持多智能体协作交棒',
        httpStatus: 400,
      }
    }
    return undefined
  }

  private createTurnDeliveryContext(): ScheduleTurnDeliveryContext {
    return {
      host: this.host,
      isStopped: () => this.deps.isStopped(),
      findMatchingSchedule: (messageId, sessionId) =>
        this.deps.crud.findMatchingSchedule(messageId, sessionId),
      resolveInferredOrigin: (entry) => this.promptInjector.resolveInferredOrigin(entry),
      attachScheduledSessionWorkspace: (session, primaryTarget, inferredOrigin) =>
        this.promptInjector.attachScheduledSessionWorkspace(session, primaryTarget, inferredOrigin),
      maybeTitleScheduleSession: (session, title) => this.maybeTitleScheduleSession(session, title),
    }
  }

  private async deliverStep(
    session: Session,
    turn: ActiveScheduleTurn,
    stepText: string,
    kind: 'intermediate' | 'standalone',
  ): Promise<void> {
    await deliverIntermediateScheduledStep(
      this.createTurnDeliveryContext(),
      session,
      turn,
      stepText,
      kind,
    )
  }

  private async attachScheduledSessionEarly(session: Session, messageId: string): Promise<void> {
    if (!session.header.cwd) return
    const entry = await this.deps.crud.findMatchingSchedule(messageId, session.id)
    if (!entry) {
      await this.host.workspaces.attachSession(session.header.cwd, '', session.id)
      return
    }
    this.promptInjector.recordSessionScheduleId(session.id, entry.id)
    const inferredOrigin = await this.promptInjector.resolveInferredOrigin(entry)
    const explicit = this.host.store.getScheduleBinding(entry.id)
    const targets: readonly LarkScheduleTarget[] =
      explicit && explicit.targets.length > 0
        ? explicit.targets
        : inferredOrigin
          ? [{ botId: inferredOrigin.botId, chatId: inferredOrigin.chatId }]
          : []
    await this.promptInjector.attachScheduledSessionWorkspace(session, targets[0], inferredOrigin)
    this.maybeTitleScheduleSession(session, entry.title)
  }

  private maybeTitleScheduleSession(session: Session, scheduleTitle: string): void {
    const titleService = this.host.ctx.get('sessionTitle' as never) as
      | {
          get?: (s: Session) => { source?: { kind?: string } } | undefined
          rename?: (s: Session, t: string) => unknown
        }
      | undefined
    if (!titleService?.rename) return
    const existing = titleService.get?.(session)
    if (existing?.source?.kind === 'user') return
    try {
      titleService.rename(session, `定时 · ${scheduleTitle}`.slice(0, 60))
    } catch {
      // Ignore if session is already closed.
    }
  }
}
