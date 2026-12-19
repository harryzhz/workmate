import { DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR } from '../agent-tool-facade.js'
import {
  SessionIdentityError,
  type ResolvedCliSessionIdentity,
} from '../bridge-manager.js'
import type { CreateReminderInput, UpdateReminderInput } from '../reminder-service.js'
import type { ScheduleCreateInputLike } from '../schedule-notifier.js'
import { normalizeScheduleTarget } from '../storage/config-repo.js'
import type {
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
} from '../types.js'
import { isPrivilegedConsoleCaller } from './admin-cli-guard.js'
import { resolveCliCallerScope, resolveScopedRequestSessionId } from './cli-scope.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

export const automationRoutes: readonly LarkRouteDefinition[] = [
  // ── Schedules ──────────────────────────────────────────────────────────
  {
    method: 'GET',
    pattern: '/schedules',
    policy: 'owner_or_cli',
    handler: async ({ manager }) => {
      const payload = await manager.schedules.listViews()
      return ok({ ok: true, ...payload })
    },
  },
  {
    method: 'POST',
    pattern: '/schedules',
    policy: 'console_admin',
    handler: async ({ manager, request }) => {
      const body = bodyRecord(request.body) as {
        title?: unknown
        prompt?: unknown
        timing?: ScheduleCreateInputLike['timing']
        targetKind?: unknown
        cwd?: unknown
        agentPreset?: unknown
        binding?: {
          enabled?: unknown
          targets?: unknown
          deliveryMode?: unknown
          notifyOn?: unknown
          sendIntermediateMessages?: unknown
          skipNonWorkdays?: unknown
          runAsUnionId?: unknown
          delegateCreatorIdentity?: unknown
        }
      }
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
      if (!title || !prompt || !body.timing) {
        return ok({ ok: false, error: '任务名称、执行指令和触发规则不能为空' }, 400)
      }
      const targetKind = body.targetKind === 'new_once' ? 'new_once' : 'new'
      const rawBinding = body.binding && typeof body.binding === 'object' ? body.binding : undefined
      const targets: LarkScheduleTarget[] = Array.isArray(rawBinding?.targets)
        ? rawBinding.targets
            .map((item) => normalizeScheduleTarget(item))
            .filter((item): item is LarkScheduleTarget => Boolean(item))
        : []
      const rawRunAs =
        typeof rawBinding?.runAsUnionId === 'string' ? rawBinding.runAsUnionId.trim() : ''
      const normalizedRunAs =
        rawRunAs && rawRunAs.toLowerCase() !== 'auto' && rawRunAs.toLowerCase() !== 'none'
          ? manager.identity?.findMember(rawRunAs)?.unionId ?? rawRunAs
          : undefined
      if (rawBinding?.delegateCreatorIdentity === true && !normalizedRunAs) {
        return ok(
          {
            ok: false,
            code: 'delegate_identity_requires_explicit_member',
            error: DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR,
          },
          400,
        )
      }
      const bindingEnabled = rawBinding?.enabled === true
      const created = await manager.schedules.createAndBind({
        title,
        prompt,
        timing: body.timing,
        targetKind,
        ...(typeof body.cwd === 'string' && body.cwd.trim() ? { cwd: body.cwd.trim() } : {}),
        ...(typeof body.agentPreset === 'string' && body.agentPreset.trim()
          ? { agentPreset: body.agentPreset.trim() }
          : {}),
        bindingEnabled,
        ...(bindingEnabled && targets.length > 0 ? { targets } : {}),
        ...(rawBinding?.deliveryMode === 'chat' || rawBinding?.deliveryMode === 'thread'
          ? { deliveryMode: rawBinding.deliveryMode as LarkScheduleDeliveryMode }
          : {}),
        ...(rawBinding?.notifyOn === 'non_empty' ||
        rawBinding?.notifyOn === 'always' ||
        rawBinding?.notifyOn === 'error_only'
          ? { notifyOn: rawBinding.notifyOn as LarkScheduleNotifyOn }
          : {}),
        ...(typeof rawBinding?.sendIntermediateMessages === 'boolean'
          ? { sendIntermediateMessages: rawBinding.sendIntermediateMessages }
          : {}),
        ...(typeof rawBinding?.skipNonWorkdays === 'boolean'
          ? { skipNonWorkdays: rawBinding.skipNonWorkdays }
          : {}),
        ...(normalizedRunAs ? { runAsUnionId: normalizedRunAs } : {}),
        ...(rawBinding?.delegateCreatorIdentity === true ? { delegateCreatorIdentity: true } : {}),
      })
      return ok({ ok: true, ...created }, 201)
    },
  },
  {
    method: 'POST',
    pattern: '/schedules/clear-ended',
    policy: 'console_admin',
    handler: async ({ manager, request }) => {
      const body = bodyRecord(request.body) as { botId?: unknown }
      const botId = typeof body.botId === 'string' && body.botId.trim() ? body.botId.trim() : undefined
      const res = await manager.schedules.deleteInactive(botId)
      return ok(res, res.ok ? 200 : 400)
    },
  },
  {
    method: 'PUT',
    pattern: '/schedules/:scheduleId',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, params, auth, url }) => {
      const body = bodyRecord(request.body)
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        typeof manager.assertCliScheduleScope === 'function'
      ) {
        const rawSessionId = resolveScopedRequestSessionId(
          request,
          url.searchParams.get('sessionId') ?? undefined,
          { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
        )
        const rawTargets: LarkScheduleTarget[] = Array.isArray(body.targets)
          ? body.targets
              .filter(
                (item): item is { botId: string; chatId: string } =>
                  Boolean(item) &&
                  typeof item === 'object' &&
                  typeof (item as { botId?: unknown }).botId === 'string' &&
                  typeof (item as { chatId?: unknown }).chatId === 'string',
              )
              .map((item) => ({ botId: item.botId.trim(), chatId: item.chatId.trim() }))
              .filter((item) => Boolean(item.botId && item.chatId))
          : []
        await manager.assertCliScheduleScope(params.scheduleId!, {
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
          nextTargets: rawTargets,
        })
      }
      const nextPayload: Record<string, unknown> = { ...body, scheduleId: params.scheduleId! }
      if (auth.isCliAuthenticated && !isPrivilegedCli) {
        if (
          Object.prototype.hasOwnProperty.call(body, 'runAsUnionId') &&
          typeof body.runAsUnionId === 'string' &&
          body.runAsUnionId.trim()
        ) {
          return ok(
            {
              ok: false,
              code: 'run_as_override_forbidden',
              error: '普通会话中禁止修改定时任务的执行身份（--run-as）；请由管理员或在控制台修改',
            },
            403,
          )
        }
        if (
          Object.prototype.hasOwnProperty.call(body, 'delegateCreatorIdentity') &&
          body.delegateCreatorIdentity === true
        ) {
          return ok(
            {
              ok: false,
              code: 'delegate_identity_override_forbidden',
              error:
                '普通会话中禁止开启定时任务的同机协作执行身份透传（delegateCreatorIdentity）；请由管理员或在控制台开启',
            },
            403,
          )
        }
        delete nextPayload.createdByUnionId
        delete nextPayload.createdByName
        delete nextPayload.runAsUnionId
        delete nextPayload.delegateCreatorIdentity
      } else {
        if (Object.prototype.hasOwnProperty.call(body, 'runAsUnionId')) {
          const rawRunAs = typeof body.runAsUnionId === 'string' ? body.runAsUnionId.trim() : ''
          if (!rawRunAs || rawRunAs.toLowerCase() === 'auto' || rawRunAs.toLowerCase() === 'none') {
            nextPayload.runAsUnionId = ''
          } else {
            nextPayload.runAsUnionId = manager.identity?.findMember(rawRunAs)?.unionId ?? rawRunAs
          }
        }
        if (
          Object.prototype.hasOwnProperty.call(body, 'delegateCreatorIdentity') &&
          typeof body.delegateCreatorIdentity !== 'boolean'
        ) {
          delete nextPayload.delegateCreatorIdentity
        }
        const existing = manager.store.getScheduleBinding(params.scheduleId!)
        const effectiveDelegate = Object.prototype.hasOwnProperty.call(
          nextPayload,
          'delegateCreatorIdentity',
        )
          ? nextPayload.delegateCreatorIdentity === true
          : existing?.delegateCreatorIdentity === true
        const effectiveRunAs =
          (Object.prototype.hasOwnProperty.call(nextPayload, 'runAsUnionId')
            ? typeof nextPayload.runAsUnionId === 'string'
              ? nextPayload.runAsUnionId.trim()
              : ''
            : existing?.runAsUnionId?.trim()) || ''
        const effectiveCreatedBy =
          (Object.prototype.hasOwnProperty.call(nextPayload, 'createdByUnionId')
            ? typeof nextPayload.createdByUnionId === 'string'
              ? nextPayload.createdByUnionId.trim()
              : ''
            : existing?.createdByUnionId?.trim()) || ''
        if (effectiveDelegate && !effectiveRunAs && !effectiveCreatedBy) {
          return ok(
            {
              ok: false,
              code: 'delegate_identity_requires_explicit_member',
              error: DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR,
            },
            400,
          )
        }
      }
      const saved = manager.store.upsertScheduleBinding(nextPayload)
      void manager.schedules.refreshScheduleContextCache().catch(() => {})
      return ok({ ok: true, binding: saved })
    },
  },
  {
    method: 'DELETE',
    pattern: '/schedules/:scheduleId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const deleted = manager.store.deleteScheduleBinding(params.scheduleId!)
      return ok({ ok: true, deleted })
    },
  },
  {
    method: 'PATCH',
    pattern: '/schedules/:scheduleId/rule',
    policy: 'console_admin',
    handler: async ({ manager, request, params }) => {
      const body = bodyRecord(request.body) as {
        title?: unknown
        prompt?: unknown
        timing?: ScheduleCreateInputLike['timing']
        targetKind?: unknown
        sessionId?: unknown
        cwd?: unknown
        agentPreset?: unknown
        active?: unknown
        expectedUpdatedAt?: unknown
      }
      if (body.active !== undefined && typeof body.active !== 'boolean') {
        return ok({ ok: false, error: 'active 必须是布尔值' }, 400)
      }
      const targetKind =
        body.targetKind === 'new' || body.targetKind === 'new_once' || body.targetKind === 'session'
          ? body.targetKind
          : undefined
      const updated = await manager.schedules.updateSchedule(params.scheduleId!, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
        ...(body.timing !== undefined ? { timing: body.timing } : {}),
        ...(targetKind !== undefined ? { targetKind } : {}),
        ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
        ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
        ...(typeof body.agentPreset === 'string' ? { agentPreset: body.agentPreset } : {}),
        ...(typeof body.active === 'boolean' ? { active: body.active } : {}),
        ...(body.expectedUpdatedAt === null || typeof body.expectedUpdatedAt === 'string'
          ? { expectedUpdatedAt: body.expectedUpdatedAt }
          : {}),
      })
      if (!updated.ok) {
        const status =
          updated.code === 'schedule_not_found'
            ? 404
            : updated.code === 'schedule_conflict'
              ? 409
              : 400
        return ok(updated, status)
      }
      return ok(updated)
    },
  },
  {
    method: 'DELETE',
    pattern: '/schedules/:scheduleId/task',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const deleted = await manager.schedules.deleteSchedule(params.scheduleId!)
      if (!deleted.ok) {
        const status =
          deleted.code === 'schedule_not_found'
            ? 404
            : deleted.code === 'schedule_conflict'
              ? 409
              : 400
        return ok(deleted, status)
      }
      return ok(deleted)
    },
  },
  {
    method: 'GET',
    pattern: '/schedules/:scheduleId/history',
    policy: 'owner_or_cli',
    handler: async ({ manager, params, url }) => {
      const rawLimit = url.searchParams.get('limit')
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 20
      const before = url.searchParams.get('before')?.trim() || undefined
      const res = await manager.schedules.getHistory(params.scheduleId!, {
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        ...(before ? { before } : {}),
      })
      if (!res.ok) {
        const status = res.code === 'schedule_not_found' ? 404 : 400
        return ok(res, status)
      }
      return ok({ ok: true, ...res.page })
    },
  },
  {
    method: 'POST',
    pattern: '/schedules/:scheduleId/run',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, params, auth, url }) => {
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        typeof manager.assertCliScheduleScope === 'function'
      ) {
        const rawSessionId = resolveScopedRequestSessionId(
          request,
          url.searchParams.get('sessionId') ?? undefined,
          { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
        )
        await manager.assertCliScheduleScope(params.scheduleId!, {
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
        })
      }
      const runRes = await manager.schedules.runNow(params.scheduleId!)
      return ok(runRes, runRes.ok ? 200 : 400)
    },
  },

  // ── Proactive One-Shot Reminders ───────────────────────────────────────
  {
    method: 'GET',
    pattern: '/reminders',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const rawFilter = url.searchParams.get('status')
      const filter = rawFilter === 'active' || rawFilter === 'archived' ? rawFilter : 'all'
      const scope = resolveCliCallerScope(manager, request, auth)
      const allReminders = manager.store.listReminders(filter)
      if (scope.enforced) {
        if (scope.unresolved || !scope.botId) {
          return ok({ ok: true, reminders: [] })
        }
        const scopedReminders = allReminders.filter((r) => {
          if (r.origin.botId !== scope.botId) return false
          if (!scope.isDreaming && scope.chatId) {
            return r.origin.chatId === scope.chatId
          }
          return true
        })
        return ok({ ok: true, reminders: scopedReminders })
      }
      return ok({ ok: true, reminders: allReminders })
    },
  },
  {
    method: 'POST',
    pattern: '/reminders',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, auth }) => {
      if (!manager.reminders) {
        return ok({ ok: false, error: 'reminder_service_unavailable' }, 400)
      }
      const rawBody = bodyRecord(request.body) as unknown as CreateReminderInput & {
        sessionId?: string
      }
      const {
        sessionId: rawSessionId,
        creationMode: rawCreationMode,
        createdByUnionId: rawCreatedByUnionId,
        createdByOpenId: rawCreatedByOpenId,
        createdByName: rawCreatedByName,
        ...restBody
      } = rawBody
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      const effectiveRawSessionId = resolveScopedRequestSessionId(
        request,
        typeof rawSessionId === 'string' ? rawSessionId : undefined,
        { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
      )
      const identity: ResolvedCliSessionIdentity =
        typeof manager.resolveCliSessionIdentity === 'function'
          ? manager.resolveCliSessionIdentity(effectiveRawSessionId, request.externalSessionId)
          : ((): ResolvedCliSessionIdentity => {
              const rawStr = effectiveRawSessionId ?? ''
              const extStr = request.externalSessionId?.trim() ?? ''
              if (!rawStr && !extStr) {
                return { provided: false, unresolved: false }
              }
              const effectiveRaw = rawStr || `ext:${extStr}`
              const canonical =
                typeof manager.resolveCliSessionId === 'function'
                  ? manager.resolveCliSessionId(effectiveRaw)
                  : rawStr && !rawStr.startsWith('ext:')
                    ? rawStr
                    : undefined
              return {
                ...(canonical ? { canonicalSessionId: canonical } : {}),
                provided: true,
                unresolved: !canonical,
                rawSessionId: effectiveRaw,
              }
            })()
      const hasExplicitTarget = Boolean(
        typeof restBody.botId === 'string' &&
          restBody.botId.trim() &&
          ((typeof restBody.chatId === 'string' && restBody.chatId.trim()) ||
            (typeof restBody.userOpenId === 'string' && restBody.userOpenId.trim())),
      )
      if (identity.unresolved && !hasExplicitTarget) {
        throw new SessionIdentityError(
          'unresolved_session_context',
          `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝创建提醒以防止归属到默认智能体；请显式指定 --bot 与 --chat/--user`,
          400,
        )
      }
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        identity.provided &&
        !identity.unresolved &&
        typeof manager.resolveAgentContext === 'function'
      ) {
        const ctxInfo = manager.resolveAgentContext(
          effectiveRawSessionId,
          request.externalSessionId,
        )
        if (ctxInfo.bound && ctxInfo.botId) {
          const explicitBot = typeof restBody.botId === 'string' ? restBody.botId.trim() : ''
          const explicitChat = typeof restBody.chatId === 'string' ? restBody.chatId.trim() : ''
          if (explicitBot && explicitBot !== ctxInfo.botId) {
            throw new SessionIdentityError(
              'cross_scope_reminder_forbidden',
              `当前会话归属智能体 "${ctxInfo.botId}"，禁止跨智能体创建归属 "${explicitBot}" 的提醒事项`,
              403,
            )
          }
          if (explicitChat && ctxInfo.chatId && explicitChat !== ctxInfo.chatId) {
            throw new SessionIdentityError(
              'cross_scope_reminder_forbidden',
              `当前会话归属群聊 "${ctxInfo.chatId}"，禁止跨群创建投递到 "${explicitChat}" 的提醒事项`,
              403,
            )
          }
        }
      }
      // CLI callers must never override the bot's configured creationMode or forge creator identity.
      const allowExplicitCreator = auth.isHostOperator || auth.isOwnerWebSession
      const normalizedCreatorUnion =
        allowExplicitCreator && typeof rawCreatedByUnionId === 'string' && rawCreatedByUnionId.trim()
          ? manager.identity?.findMember(rawCreatedByUnionId.trim())?.unionId ??
            rawCreatedByUnionId.trim()
          : undefined
      const body: CreateReminderInput = {
        ...restBody,
        ...(!auth.isCliAuthenticated && rawCreationMode !== undefined
          ? { creationMode: rawCreationMode }
          : {}),
        ...(normalizedCreatorUnion ? { createdByUnionId: normalizedCreatorUnion } : {}),
        ...(allowExplicitCreator && typeof rawCreatedByOpenId === 'string' && rawCreatedByOpenId.trim()
          ? { createdByOpenId: rawCreatedByOpenId.trim() }
          : {}),
        ...(allowExplicitCreator && typeof rawCreatedByName === 'string' && rawCreatedByName.trim()
          ? { createdByName: rawCreatedByName.trim() }
          : {}),
        ...(identity.canonicalSessionId ? { sessionId: identity.canonicalSessionId } : {}),
      }
      const item = await manager.reminders.create(body)
      return ok({ ok: true, reminder: item }, 201)
    },
  },
  {
    method: 'PUT',
    pattern: '/reminders/:reminderId',
    policy: 'owner_or_cli',
    handler: ({ manager, request, params, auth, url }) => {
      if (!manager.reminders) {
        return ok({ ok: false, error: 'reminder_service_unavailable' }, 400)
      }
      const rawBody = bodyRecord(request.body) as unknown as UpdateReminderInput
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      const rawSessionId = resolveScopedRequestSessionId(
        request,
        typeof rawBody.sessionId === 'string' ? rawBody.sessionId : undefined,
        { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
        url.searchParams.get('sessionId') ?? undefined,
      )
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        typeof manager.assertCliReminderScope === 'function'
      ) {
        manager.assertCliReminderScope(params.reminderId!, {
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
        })
      }
      const canonicalSessionId =
        typeof manager.resolveCliSessionIdentity === 'function'
          ? manager.resolveCliSessionIdentity(rawSessionId, request.externalSessionId)
              .canonicalSessionId
          : rawSessionId
      const body: UpdateReminderInput = {
        ...rawBody,
        ...(canonicalSessionId ? { sessionId: canonicalSessionId } : {}),
      }
      const updated = manager.reminders.update(params.reminderId!, body)
      return ok({ ok: true, reminder: updated })
    },
  },
  {
    method: 'POST',
    pattern: '/reminders/:reminderId/approve',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const approved = await manager.reminders.approve(params.reminderId!)
      return ok({ ok: true, reminder: approved })
    },
  },
  {
    method: 'POST',
    pattern: '/reminders/:reminderId/cancel',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, params, auth, url }) => {
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        typeof manager.assertCliReminderScope === 'function'
      ) {
        const rawSessionId = resolveScopedRequestSessionId(
          request,
          url.searchParams.get('sessionId') ?? undefined,
          { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
        )
        manager.assertCliReminderScope(params.reminderId!, {
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
        })
      }
      const cancelled = await manager.reminders.cancel(params.reminderId!, 'cancelled')
      return ok({ ok: true, reminder: cancelled })
    },
  },
  {
    method: 'POST',
    pattern: '/reminders/:reminderId/run',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, params, auth, url }) => {
      const reminderId = params.reminderId!
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        typeof manager.assertCliReminderScope === 'function'
      ) {
        const rawSessionId = resolveScopedRequestSessionId(
          request,
          url.searchParams.get('sessionId') ?? undefined,
          { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
        )
        manager.assertCliReminderScope(reminderId, {
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
        })
      }
      const body = bodyRecord(request.body) as { async?: boolean }
      const reminder =
        body.async === true && typeof manager.reminders.triggerNow === 'function'
          ? await manager.reminders.triggerNow(reminderId)
          : await manager.reminders.runNow(reminderId)
      return ok({ ok: true, reminder })
    },
  },
  {
    method: 'DELETE',
    pattern: '/reminders/:reminderId',
    policy: 'owner_or_cli',
    handler: ({ manager, request, params, auth, url }) => {
      const isPrivilegedCli = isPrivilegedConsoleCaller(manager, request, auth)
      if (
        auth.isCliAuthenticated &&
        !isPrivilegedCli &&
        typeof manager.assertCliReminderScope === 'function'
      ) {
        const rawSessionId = resolveScopedRequestSessionId(
          request,
          url.searchParams.get('sessionId') ?? undefined,
          { isPrivileged: isPrivilegedCli, isCliAuthenticated: auth.isCliAuthenticated },
        )
        manager.assertCliReminderScope(params.reminderId!, {
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
        })
      }
      const deleted = manager.store.deleteReminder(params.reminderId!)
      return ok({ ok: deleted }, deleted ? 200 : 404)
    },
  },
]
