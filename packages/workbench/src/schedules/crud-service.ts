import { resolveEffectiveAgentRuntime, resolveEffectiveWorkingDir } from '@workmate/channel-lark'
import { assertExistingWorkingDirectory } from '../fs-browser.js'
import type {
  LarkScheduleBinding,
  LarkScheduleDeliveryMode,
  LarkScheduleDeliveryRecord,
  LarkScheduleHistoryPage,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
  LarkScheduleView,
} from '../types.js'
import type { SchedulePromptInjector } from './prompt-injector.js'
import { formatScheduleRuleSummary } from './rule-format.js'
import type {
  HostScheduleService,
  ScheduleCreateInputLike,
  ScheduleDeliveryHost,
  ScheduleEntryLike,
  ScheduleUpdatePatchLike,
} from './types.js'

export interface ScheduleCrudServiceDeps {
  readonly host: ScheduleDeliveryHost
  readonly promptInjector: SchedulePromptInjector
  readonly isStopped: () => boolean
  readonly runBackground: (label: string, task: () => Promise<void>) => void
}

/**
 * Owns DSH host `schedule` service adaptation, schedule view projection,
 * CRUD mutations, history queries, and deleted-binding pruning.
 */
export class ScheduleCrudService {
  constructor(private readonly deps: ScheduleCrudServiceDeps) {}

  private get host(): ScheduleDeliveryHost {
    return this.deps.host
  }

  private get promptInjector(): SchedulePromptInjector {
    return this.deps.promptInjector
  }

  service(): HostScheduleService | undefined {
    return this.host.ctx.get('schedule' as never) as HostScheduleService | undefined
  }

  async listViews(): Promise<{ readonly available: boolean; readonly schedules: LarkScheduleView[] }> {
    const service = this.service()
    if (!service) return { available: false, schedules: [] }
    const entries = await service.catalog()
    const views: LarkScheduleView[] = []
    for (const entry of entries) {
      this.promptInjector.catalogById.set(entry.id, entry)
      const explicit = this.host.store.getScheduleBinding(entry.id)
      const inferredOrigin = await this.promptInjector.resolveInferredOrigin(entry)
      if (inferredOrigin) this.promptInjector.inferredOriginById.set(entry.id, inferredOrigin)
      const rawBinding: LarkScheduleBinding = explicit ?? {
        scheduleId: entry.id,
        enabled: Boolean(inferredOrigin),
        targets: [],
        deliveryMode: entry.kind === 'after' || entry.kind === 'at' ? 'thread' : 'chat',
        notifyOn: 'non_empty',
      }
      const binding: LarkScheduleBinding =
        rawBinding.targets.length > 0
          ? {
              ...rawBinding,
              targets: rawBinding.targets.map((t) => this.promptInjector.resolveTargetDisplay(t)),
            }
          : rawBinding
      views.push({
        id: entry.id,
        title: entry.title,
        prompt: entry.prompt,
        kind: entry.kind,
        ruleSummary: formatScheduleRuleSummary(entry),
        status: entry.status,
        scheduledAt: entry.scheduledAt,
        executionActive: Boolean(entry.executionActive),
        ...(entry.time !== undefined ? { time: entry.time } : {}),
        ...(entry.timeZone !== undefined ? { timeZone: entry.timeZone } : {}),
        ...(entry.weekdays !== undefined ? { weekdays: [...entry.weekdays] } : {}),
        ...(entry.everySeconds !== undefined ? { everySeconds: entry.everySeconds } : {}),
        ...(entry.afterSeconds !== undefined ? { afterSeconds: entry.afterSeconds } : {}),
        ...(entry.expression !== undefined ? { expression: entry.expression } : {}),
        ...(entry.rrule !== undefined ? { rrule: entry.rrule } : {}),
        ...(entry.target ? { target: entry.target } : {}),
        ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
        ...(entry.deliveryFloorEndsAt !== undefined
          ? { deliveryFloorEndsAt: entry.deliveryFloorEndsAt }
          : {}),
        ...(entry.lastDelivery?.deliveredAt
          ? { lastDeliveredAt: entry.lastDelivery.deliveredAt }
          : {}),
        ...(entry.lastDelivery?.targetSessionId
          ? { lastTargetSessionId: entry.lastDelivery.targetSessionId }
          : {}),
        ...(entry.lastDelivery?.messageId
          ? { lastDeliveryMessageId: entry.lastDelivery.messageId }
          : {}),
        ...(inferredOrigin ? { inferredOrigin } : {}),
        configured: Boolean(explicit),
        binding,
      })
    }
    return { available: true, schedules: views }
  }

  async resolveEffectiveTargets(scheduleId: string): Promise<readonly LarkScheduleTarget[]> {
    const id = scheduleId.trim()
    if (!id) return []
    const explicit = this.host.store.getScheduleBinding(id)
    if (explicit && explicit.targets.length > 0) {
      return explicit.targets
    }
    const cachedInferred = this.promptInjector.inferredOriginById.get(id)
    if (cachedInferred) {
      return [{ botId: cachedInferred.botId, chatId: cachedInferred.chatId }]
    }
    const service = this.service()
    if (service?.view) {
      const entry = await service.view({ id })
      if (!('code' in entry)) {
        const inferred = await this.promptInjector.resolveInferredOrigin(entry)
        if (inferred) {
          return [{ botId: inferred.botId, chatId: inferred.chatId }]
        }
      }
    }
    return []
  }

  async createAndBind(input: {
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
    const service = this.service()
    if (!service?.create) {
      throw new Error('当前宿主未启用自动化任务创建能力')
    }
    const primaryTarget = input.targets?.[0]
    const resolvedBotId = input.botId?.trim() || primaryTarget?.botId
    const bot = resolvedBotId ? this.host.store.getBot(resolvedBotId) : undefined
    const group =
      bot && primaryTarget && primaryTarget.botId === bot.id
        ? (typeof this.host.store.getEffectiveGroup === 'function'
            ? this.host.store.getEffectiveGroup(bot.id, primaryTarget.chatId)
            : this.host.store.getGroup(bot.id, primaryTarget.chatId))
        : undefined
    const rawCwd =
      input.cwd?.trim() || (bot ? resolveEffectiveWorkingDir(bot, group) : undefined)
    const resolvedCwd = rawCwd ? assertExistingWorkingDirectory(rawCwd) : undefined
    const resolvedPreset =
      input.agentPreset?.trim() ||
      (bot ? resolveEffectiveAgentRuntime(bot, group).agentPreset : undefined)
    const createSpec =
      resolvedCwd || resolvedPreset
        ? {
            ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
            ...(resolvedPreset ? { agentPreset: resolvedPreset } : {}),
          }
        : undefined
    const targetKind = input.targetKind === 'new_once' ? 'new_once' : 'new'
    const entry = await service.create({
      title: input.title,
      prompt: input.prompt,
      timing: input.timing,
      target: {
        kind: targetKind,
        ...(createSpec ? { create: createSpec } : {}),
      },
    })
    this.promptInjector.bumpRefreshEpoch()
    this.promptInjector.catalogById.set(entry.id, entry)
    let binding: LarkScheduleBinding | undefined
    const shouldBind =
      input.bindingEnabled === true ||
      (input.bindingEnabled !== false && Boolean(input.targets && input.targets.length > 0))
    const hasNotifyTargets = shouldBind && Boolean(input.targets && input.targets.length > 0)
    const hasIdentityMeta = Boolean(
      input.createdByUnionId?.trim() ||
        input.runAsUnionId?.trim() ||
        input.delegateCreatorIdentity === true,
    )
    if (hasNotifyTargets || hasIdentityMeta) {
      binding = this.host.store.upsertScheduleBinding({
        scheduleId: entry.id,
        enabled: hasNotifyTargets,
        targets: hasNotifyTargets ? input.targets! : [],
        deliveryMode: input.deliveryMode ?? 'chat',
        notifyOn: input.notifyOn ?? 'non_empty',
        ...(input.sendIntermediateMessages ? { sendIntermediateMessages: true } : {}),
        ...(input.skipNonWorkdays ? { skipNonWorkdays: true } : {}),
        ...(input.createdByUnionId?.trim() ? { createdByUnionId: input.createdByUnionId.trim() } : {}),
        ...(input.createdByName?.trim() ? { createdByName: input.createdByName.trim() } : {}),
        ...(input.runAsUnionId?.trim() ? { runAsUnionId: input.runAsUnionId.trim() } : {}),
        ...(input.delegateCreatorIdentity === true ? { delegateCreatorIdentity: true } : {}),
      })
      this.deps.runBackground('schedule context cache refresh', () =>
        this.promptInjector.refreshScheduleContextCache(),
      )
    }
    return { entry, ...(binding ? { binding } : {}) }
  }

  async updateSchedule(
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
    const id = scheduleId.trim()
    if (!id) throw new Error('scheduleId 不能为空')
    const service = this.service()
    if (!service?.edit) {
      throw new Error('当前宿主未启用自动化任务编辑能力')
    }

    let title: string | undefined
    if (input.title !== undefined) {
      title = input.title.trim()
      if (!title) throw new Error('标题不能为空')
    }

    let prompt: string | undefined
    if (input.prompt !== undefined) {
      prompt = input.prompt.trim()
      if (!prompt) throw new Error('提示词不能为空')
    }

    let target: ScheduleUpdatePatchLike['target']
    if (input.targetKind !== undefined || input.cwd !== undefined || input.agentPreset !== undefined) {
      const targetResult = await this.resolveUpdatedScheduleTarget(service, id, input)
      if (!targetResult.ok) return targetResult
      target = targetResult.target
    }

    const patch: ScheduleUpdatePatchLike = {
      ...(title !== undefined ? { title } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(input.timing !== undefined ? { timing: input.timing } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    }
    if (Object.keys(patch).length === 0) {
      throw new Error('请至少指定一个要更新的字段（title、prompt、timing、active、cwd 或 agentPreset）')
    }

    const res = await service.edit({
      id,
      action: 'update',
      patch,
      ...(input.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
    })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_not_found'
          ? '未找到该自动化任务'
          : res.code === 'schedule_conflict'
            ? '自动化任务已被其他操作修改，请重试'
            : res.code
      return { ok: false, code: res.code, error: friendly }
    }
    if ('deleted' in res) {
      throw new Error('意外的删除响应')
    }
    this.promptInjector.catalogById.set(res.id, res)
    this.deps.runBackground('schedule context cache refresh', () =>
      this.promptInjector.refreshScheduleContextCache(),
    )
    const binding = this.host.store.getScheduleBinding(res.id)
    return {
      ok: true,
      entry: res,
      ruleSummary: formatScheduleRuleSummary(res),
      ...(binding ? { binding } : {}),
    }
  }

  async deleteSchedule(
    scheduleId: string,
  ): Promise<
    | { readonly ok: true; readonly id: string; readonly deleted: true; readonly bindingDeleted: boolean }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const id = scheduleId.trim()
    if (!id) throw new Error('scheduleId 不能为空')
    const service = this.service()
    if (!service?.edit) {
      throw new Error('当前宿主未启用自动化任务删除能力')
    }
    const res = await service.edit({ id, action: 'delete' })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_not_found'
          ? '未找到该自动化任务'
          : res.code === 'schedule_conflict'
            ? '自动化任务已被其他操作修改，请重试'
            : res.code
      return { ok: false, code: res.code, error: friendly }
    }
    this.promptInjector.bumpRefreshEpoch()
    this.promptInjector.catalogById.delete(id)
    this.promptInjector.inferredOriginById.delete(id)
    const bindingDeleted = this.host.store.deleteScheduleBinding(id)
    return { ok: true, id, deleted: true, bindingDeleted }
  }

  async deleteInactive(botId?: string): Promise<
    | { readonly ok: true; readonly deleted: number; readonly botId?: string }
    | { readonly ok: false; readonly error: string }
  > {
    const targetBotId = botId?.trim() || undefined
    const service = this.service()
    if (targetBotId) {
      if (!service?.edit) {
        return { ok: false, error: '当前宿主未启用自动化任务删除能力' }
      }
      const { schedules } = await this.listViews()
      let deleted = 0
      for (const item of schedules) {
        if (item.status !== 'ended') continue
        const explicitTargets = item.binding?.targets ?? []
        const belongsToBot =
          explicitTargets.length > 0
            ? explicitTargets.every((t) => t.botId === targetBotId)
            : item.inferredOrigin?.botId === targetBotId
        if (!belongsToBot) continue
        const res = await this.deleteSchedule(item.id)
        if (res.ok) deleted += 1
      }
      this.deps.runBackground('schedule context cache refresh', () =>
        this.promptInjector.refreshScheduleContextCache(),
      )
      return { ok: true, deleted, botId: targetBotId }
    }
    if (!service?.deleteInactive) {
      return { ok: false, error: '当前宿主未启用清理已结束任务能力' }
    }
    const res = await service.deleteInactive()
    await this.pruneDeletedBindings().catch(() => {})
    this.deps.runBackground('schedule context cache refresh', () =>
      this.promptInjector.refreshScheduleContextCache(),
    )
    return { ok: true, deleted: res.deleted }
  }

  async getHistory(
    scheduleId: string,
    opts?: { readonly limit?: number; readonly before?: string },
  ): Promise<
    | { readonly ok: true; readonly page: LarkScheduleHistoryPage }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const id = scheduleId.trim()
    if (!id) return { ok: false, code: 'invalid_id', error: 'scheduleId 不能为空' }
    const service = this.service()
    if (!service?.history) {
      return { ok: false, code: 'unavailable', error: '当前宿主未启用执行记录查询能力' }
    }
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)))
    const res = await service.history({
      id,
      limit,
      ...(opts?.before ? { before: opts.before } : {}),
    })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_not_found'
          ? '未找到该自动化任务'
          : res.code === 'delivery_cursor_not_found'
            ? '执行记录已更新，请重新刷新'
            : res.code
      return { ok: false, code: res.code, error: friendly }
    }
    const records: LarkScheduleDeliveryRecord[] = res.records.map((r) => ({
      scheduledAt: r.scheduledAt ?? r.deliveredAt ?? '',
      deliveredAt: r.deliveredAt ?? r.scheduledAt ?? '',
      messageId: r.messageId,
      targetSessionId: r.targetSessionId,
      ...(r.prompt !== undefined ? { prompt: r.prompt } : {}),
    }))
    return {
      ok: true,
      page: {
        id: res.id ?? id,
        records,
        earlierRecordsUnavailable: Boolean(res.earlierRecordsUnavailable),
        earlierRecordsPruned: Boolean(res.earlierRecordsPruned),
        retention: res.retention ?? { days: 30, records: 100 },
        ...(res.nextBefore ? { nextBefore: res.nextBefore } : {}),
      },
    }
  }

  async runNow(scheduleId: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const service = this.service()
    if (!service) return { ok: false, error: '当前宿主未启用自动化任务服务' }
    await this.promptInjector.refreshScheduleContextCache()
    const res = await service.run({ id: scheduleId })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_execution_pending'
          ? '任务正在执行或处于 60 秒触发冷却期内，请稍后再试'
          : res.code === 'schedule_not_found'
            ? '未找到该自动化任务'
            : res.code
      return { ok: false, error: friendly }
    }
    return { ok: true }
  }

  async findMatchingSchedule(
    messageId: string,
    sessionId: string,
  ): Promise<ScheduleEntryLike | undefined> {
    const service = this.service()
    if (!service) return undefined

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entries = await service.catalog()
      const direct = entries.find((e) => e.lastDelivery?.messageId === messageId)
      if (direct) return direct

      if (service.history) {
        for (const entry of entries) {
          if (
            entry.lastDelivery?.targetSessionId !== sessionId &&
            !entry.involvedSessionIds.includes(sessionId) &&
            entry.target.kind !== 'new'
          ) {
            continue
          }
          const hist = await service.history({ id: entry.id, limit: 5 })
          if ('records' in hist && hist.records.some((r) => r.messageId === messageId)) {
            return entry
          }
        }
      }

      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 80))
      }
    }
    return undefined
  }

  async pruneDeletedBindings(): Promise<void> {
    if (this.deps.isStopped()) return
    const service = this.service()
    if (!service) return
    for (const binding of this.host.store.listScheduleBindings()) {
      if (this.deps.isStopped()) return
      try {
        const res = await service.view({ id: binding.scheduleId })
        if (this.deps.isStopped()) return
        if ('code' in res && res.code === 'schedule_not_found') {
          this.host.store.deleteScheduleBinding(binding.scheduleId)
        }
      } catch {
        // Keep binding on transient error.
      }
    }
  }

  private async resolveUpdatedScheduleTarget(
    service: HostScheduleService,
    id: string,
    input: {
      readonly targetKind?: 'new' | 'new_once' | 'session'
      readonly sessionId?: string
      readonly cwd?: string
      readonly agentPreset?: string
    },
  ): Promise<
    | { readonly ok: true; readonly target: ScheduleUpdatePatchLike['target'] }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const current = await service.view({ id })
    if ('code' in current) {
      return {
        ok: false,
        code: current.code,
        error: current.code === 'schedule_not_found' ? '未找到该自动化任务' : current.code,
      }
    }
    const nextKind = input.targetKind ?? current.target.kind
    if (nextKind === 'session') {
      const sid =
        input.sessionId?.trim() || (current.target.kind === 'session' ? current.target.sessionId : '')
      if (!sid) {
        throw new Error('复用已有会话的自动化任务不支持直接修改 cwd 或 agentPreset')
      }
      if (input.targetKind === undefined && (input.cwd !== undefined || input.agentPreset !== undefined)) {
        throw new Error('复用已有会话的自动化任务不支持直接修改 cwd 或 agentPreset')
      }
      return { ok: true, target: { kind: 'session', sessionId: sid } }
    }
    const prevCreate = current.target.kind === 'session' ? undefined : current.target.create
    const nextCwd =
      input.cwd !== undefined
        ? input.cwd.trim()
          ? assertExistingWorkingDirectory(input.cwd)
          : undefined
        : prevCreate?.cwd
    const nextPreset =
      input.agentPreset !== undefined
        ? input.agentPreset.trim() || undefined
        : prevCreate?.agentPreset
    return {
      ok: true,
      target: {
        kind: nextKind,
        create: {
          ...(nextCwd ? { cwd: nextCwd } : {}),
          ...(nextPreset ? { agentPreset: nextPreset } : {}),
        },
      },
    }
  }
}
