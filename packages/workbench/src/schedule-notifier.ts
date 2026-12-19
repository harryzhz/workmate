import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { BackgroundTaskScope } from './lifecycle/background-task-scope.js'
import type { PendingPeerHandoff } from './peer/types.js'
import { ScheduleCrudService } from './schedules/crud-service.js'
import { SchedulePromptInjector } from './schedules/prompt-injector.js'
import { formatScheduleRuleSummary } from './schedules/rule-format.js'
import { ScheduleTurnDeliveryCoordinator } from './schedules/turn-delivery.js'
import type {
  ActiveScheduleSessionContext,
  HostScheduleService,
  ScheduleCreateInputLike,
  ScheduleDeliveryHost,
  ScheduleEntryLike,
  ScheduleIdentityContext,
  ScheduleSilenceTurnResult,
  ScheduleStagePendingHandoffResult,
} from './schedules/types.js'
import type {
  LarkScheduleBinding,
  LarkScheduleDeliveryMode,
  LarkScheduleHistoryPage,
  LarkScheduleNotifyOn,
  LarkScheduleOriginHint,
  LarkScheduleTarget,
  LarkScheduleView,
} from './types.js'

export { formatScheduleRuleSummary }
export type {
  ActiveScheduleSessionContext,
  HostScheduleService,
  ScheduleCreateInputLike,
  ScheduleDeliveryHost,
  ScheduleEditRequestLike,
  ScheduleEditResultLike,
  ScheduleEntryLike,
  ScheduleIdentityContext,
  ScheduleSilenceTurnResult,
  ScheduleStagePendingHandoffResult,
  ScheduleUpdatePatchLike,
  SentScheduleMessageRef,
} from './schedules/types.js'

/**
 * Thin facade bridging DSH's `schedule` service to Lark notification groups:
 * - `SchedulePromptInjector`: `agent.followup` instrumentation, `<system_reminder>` injection,
 *   context caches, and scheduled-session origin/workspace attribution.
 * - `ScheduleCrudService`: DSH host schedule CRUD, view projection, history, and binding pruning.
 * - `ScheduleTurnDeliveryCoordinator`: `session/event` tracking, card delivery (`turn-finalizer.ts`),
 *   silence control, and Turn-End peer handoff gating.
 */
export class ScheduleNotifier {
  private readonly disposers: Array<() => void> = []
  private readonly scope: BackgroundTaskScope
  private readonly promptInjector: SchedulePromptInjector
  private readonly crud: ScheduleCrudService
  private readonly turnDelivery: ScheduleTurnDeliveryCoordinator

  constructor(private readonly host: ScheduleDeliveryHost) {
    this.scope = new BackgroundTaskScope({
      store: host.store,
      onError: (taskLabel, err) => {
        this.host.ctx.logger.warn(
          `[workmate] ${taskLabel} warning: ${err instanceof Error ? err.message : String(err)}`,
        )
      },
    })
    const isStopped = () => this.scope.isShuttingDown()
    const runBackground = (label: string, task: () => Promise<void>) =>
      this.scope.runDetached(label, task)

    this.promptInjector = new SchedulePromptInjector({
      host,
      getService: () => this.crud.service(),
      isStopped,
    })
    this.crud = new ScheduleCrudService({
      host,
      promptInjector: this.promptInjector,
      isStopped,
      runBackground,
    })
    this.turnDelivery = new ScheduleTurnDeliveryCoordinator({
      host,
      promptInjector: this.promptInjector,
      crud: this.crud,
      isStopped,
      runBackground,
    })
  }

  private runBackground(label: string, task: () => Promise<void>): void {
    this.scope.runDetached(label, task)
  }

  /** Test-internal accessor forwarding to `SchedulePromptInjector.inferredOriginById`. */
  private get inferredOriginById(): Map<string, LarkScheduleOriginHint> {
    return this.promptInjector.inferredOriginById
  }

  /** Test-internal helper forwarding to `SchedulePromptInjector.buildScheduleReminderSync`. */
  private buildScheduleReminderSync(sessionId: string, scheduleId: string): string | undefined {
    return this.promptInjector.buildScheduleReminderSync(sessionId, scheduleId)
  }

  start(): void {
    this.scope.reset()
    const offEvent = this.host.ctx.on(
      'session/event',
      (session: Session, event: SessionEvent) => {
        this.turnDelivery.onSessionEvent(session, event)
      },
      { global: true },
    )
    const offChanged = this.host.ctx.on(
      'schedule/changed' as never,
      (() => {
        this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
        this.runBackground('schedule binding prune', () => this.crud.pruneDeletedBindings())
      }) as never,
      { global: true },
    )
    const offResolve = this.host.ctx.on(
      'schedule/resolve-agent' as never,
      (async (sessionId: string, next: () => Promise<Agent>) => {
        const agent = await next()
        if (agent && !this.scope.isShuttingDown()) {
          await this.prepareAgentForScheduleDelivery(sessionId, agent)
        }
        return agent
      }) as never,
      { global: true },
    )
    this.disposers.push(offEvent, offChanged, offResolve)

    this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
  }

  stop(): void {
    this.scope.prepareShutdown()
    while (this.disposers.length > 0) {
      this.disposers.pop()?.()
    }
    this.promptInjector.dispose()
    this.turnDelivery.clear()
  }

  service(): HostScheduleService | undefined {
    return this.crud.service()
  }

  getActiveSessionContext(sessionId: string): ActiveScheduleSessionContext | undefined {
    return this.promptInjector.getActiveSessionContext(sessionId)
  }

  hasActiveTurn(sessionId: string): boolean {
    return this.turnDelivery.hasActiveTurn(sessionId)
  }

  isSessionTurnSilenced(sessionId: string): boolean {
    return this.turnDelivery.isSessionTurnSilenced(sessionId)
  }

  markSessionTurnSilent(
    sessionId: string,
    reason?: string,
    options?: { readonly force?: boolean },
  ): ScheduleSilenceTurnResult {
    return this.turnDelivery.markSessionTurnSilent(sessionId, reason, options)
  }

  stagePendingHandoff(
    sessionId: string,
    input: {
      readonly botId: string
      readonly chatId: string
      readonly handoff: PendingPeerHandoff
    },
  ): ScheduleStagePendingHandoffResult {
    return this.turnDelivery.stagePendingHandoff(sessionId, input)
  }

  getScheduleIdentityContext(sessionId: string): ScheduleIdentityContext | undefined {
    return this.promptInjector.getScheduleIdentityContext(sessionId)
  }

  prepareAgentForScheduleDelivery(sessionId: string, agent: Agent): Promise<void> {
    return this.promptInjector.prepareAgentForScheduleDelivery(sessionId, agent)
  }

  instrumentAgent(agent: Pick<Agent, 'session' | 'followup'> & Partial<Pick<Agent, 'send'>>): void {
    this.promptInjector.instrumentAgent(agent)
  }

  enrichScheduleUserMessage(
    sessionId: string,
    message: UserMessage,
    session?: Session,
  ): UserMessage {
    return this.promptInjector.enrichScheduleUserMessage(sessionId, message, session)
  }

  refreshScheduleContextCache(): Promise<void> {
    return this.promptInjector.refreshScheduleContextCache()
  }

  listViews(): Promise<{ readonly available: boolean; readonly schedules: LarkScheduleView[] }> {
    return this.crud.listViews()
  }

  resolveEffectiveTargets(scheduleId: string): Promise<readonly LarkScheduleTarget[]> {
    return this.crud.resolveEffectiveTargets(scheduleId)
  }

  createAndBind(input: {
    readonly title: string
    readonly prompt: string
    readonly timing: ScheduleCreateInputLike['timing']
    readonly targetKind?: 'new' | 'new_once'
    readonly cwd?: string
    readonly agentPreset?: string
    readonly botId?: string
    readonly targets?: readonly LarkScheduleTarget[]
    readonly deliveryMode?: LarkScheduleDeliveryMode
    readonly notifyOn?: LarkScheduleNotifyOn
    readonly sendIntermediateMessages?: boolean
    readonly skipNonWorkdays?: boolean
    readonly bindingEnabled?: boolean
    readonly createdByUnionId?: string
    readonly createdByName?: string
    readonly runAsUnionId?: string
    readonly delegateCreatorIdentity?: boolean
  }): Promise<{ readonly entry: ScheduleEntryLike; readonly binding?: LarkScheduleBinding }> {
    return this.crud.createAndBind(input)
  }

  updateSchedule(
    scheduleId: string,
    input: {
      readonly title?: string
      readonly prompt?: string
      readonly timing?: ScheduleCreateInputLike['timing']
      readonly targetKind?: 'new' | 'new_once' | 'session'
      readonly sessionId?: string
      readonly cwd?: string
      readonly agentPreset?: string
      readonly active?: boolean
      readonly expectedUpdatedAt?: string | null
    },
  ): Promise<
    | {
        readonly ok: true
        readonly entry: ScheduleEntryLike
        readonly ruleSummary: string
        readonly binding?: LarkScheduleBinding
      }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    return this.crud.updateSchedule(scheduleId, input)
  }

  deleteSchedule(
    scheduleId: string,
  ): Promise<
    | { readonly ok: true; readonly id: string; readonly deleted: true; readonly bindingDeleted: boolean }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    return this.crud.deleteSchedule(scheduleId)
  }

  deleteInactive(botId?: string): Promise<
    | { readonly ok: true; readonly deleted: number; readonly botId?: string }
    | { readonly ok: false; readonly error: string }
  > {
    return this.crud.deleteInactive(botId)
  }

  getHistory(
    scheduleId: string,
    opts?: { readonly limit?: number; readonly before?: string },
  ): Promise<
    | { readonly ok: true; readonly page: LarkScheduleHistoryPage }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    return this.crud.getHistory(scheduleId, opts)
  }

  runNow(scheduleId: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    return this.crud.runNow(scheduleId)
  }
}
