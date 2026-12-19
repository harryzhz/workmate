import {
  DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR,
  type AgentCliSendInput,
} from '../agent-tool-facade.js'
import type { ScheduleCreateInputLike } from '../schedule-notifier.js'
import { isPrivilegedConsoleCaller } from './admin-cli-guard.js'
import {
  assertCliHistoryScope,
  assertCliMessageScopeAfter,
  assertCliMessageScopeBefore,
  assertCliSendReplyTargetScope,
  assertCliSendScope,
  resolveCliCallerScope,
  resolveScopedRequestSessionId,
} from './cli-scope.js'
import type { LarkScheduleDeliveryMode, LarkScheduleNotifyOn } from '../types.js'
import {
  UPLOAD_MAX_BODY_BYTES,
  bodyRecord,
  ok,
  type LarkRouteDefinition,
} from './router.js'

export const agentRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/agent/context',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
      const sessionId = resolveScopedRequestSessionId(
        request,
        url.searchParams.get('sessionId') ?? undefined,
        { isPrivileged, isCliAuthenticated: auth.isCliAuthenticated },
      )
      const resolved = extSessionId
        ? manager.resolveAgentContext(sessionId, extSessionId)
        : manager.resolveAgentContext(sessionId)
      return ok({ ok: true, ...resolved })
    },
  },
  {
    method: 'POST',
    pattern: '/agent/send',
    policy: 'owner_or_cli',
    maxBodyBytes: UPLOAD_MAX_BODY_BYTES,
    handler: async ({ manager, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const body = bodyRecord(request.body) as unknown as AgentCliSendInput
      const scope = resolveCliCallerScope(manager, request, auth, {
        ...(typeof body.sessionId === 'string' ? { rawSessionId: body.sessionId } : {}),
      })
      assertCliSendScope(scope, body)
      await assertCliSendReplyTargetScope(manager, scope, body)
      const effectiveSessionId = resolveScopedRequestSessionId(
        request,
        typeof body.sessionId === 'string' ? body.sessionId : undefined,
        { isPrivileged: scope.isPrivileged, isCliAuthenticated: auth.isCliAuthenticated },
      )
      const sendInput: AgentCliSendInput = {
        ...body,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(extSessionId ? { externalSessionId: extSessionId } : {}),
      }
      const result = await manager.agentSend(sendInput)
      return ok({ ok: true, ...result })
    },
  },
  {
    method: 'POST',
    pattern: '/agent/silence',
    policy: 'owner_or_cli',
    handler: ({ manager, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const body = bodyRecord(request.body) as {
        sessionId?: string
        reason?: string
        force?: unknown
      }
      const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
      const effectiveSessionId = resolveScopedRequestSessionId(request, body.sessionId, {
        isPrivileged,
        isCliAuthenticated: auth.isCliAuthenticated,
      })
      const result = manager.agentSilenceTurn({
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(extSessionId ? { externalSessionId: extSessionId } : {}),
        ...(body.reason ? { reason: body.reason } : {}),
        ...(body.force === true ? { force: true } : {}),
      })
      return ok({ ok: true, ...result })
    },
  },
  {
    method: 'POST',
    pattern: '/agent/approval/request',
    policy: 'owner_or_cli_no_operator',
    handler: async ({ manager, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const body = bodyRecord(request.body) as {
        sessionId?: unknown
        toolName?: unknown
        reason?: unknown
        timeoutMs?: unknown
      }
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : ''
      if (!toolName) {
        return ok({ ok: false, error: 'toolName is required' }, 400)
      }
      const bodySessionId =
        typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
      const headerSessionId = request.sessionId?.trim() || undefined
      if (auth.isCliAuthenticated && !headerSessionId && !extSessionId) {
        return ok(
          {
            ok: false,
            code: 'approval_missing_session',
            error: 'CLI 调用请求高危操作审批必须携带有效会话上下文',
          },
          400,
        )
      }
      if (
        auth.isCliAuthenticated &&
        bodySessionId &&
        headerSessionId &&
        bodySessionId !== headerSessionId
      ) {
        return ok(
          {
            ok: false,
            code: 'approval_cross_session_forbidden',
            error: '禁止跨会话代发高危操作审批请求',
          },
          403,
        )
      }
      const rawSessionId = auth.isCliAuthenticated
        ? headerSessionId || bodySessionId
        : bodySessionId || headerSessionId
      try {
        const res = await manager.agentRequestApproval(
          {
            ...(rawSessionId ? { sessionId: rawSessionId } : {}),
            ...(extSessionId ? { externalSessionId: extSessionId } : {}),
            toolName,
            ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
            ...(typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
              ? { timeoutMs: body.timeoutMs }
              : {}),
            ...(request.signal ? { signal: request.signal } : {}),
          },
          { enforceCliScope: auth.isCliAuthenticated },
        )
        const approved = res.outcome === 'allowed-once'
        return ok({
          ok: true,
          approved,
          ...res,
        })
      } catch (err) {
        const code = (err as { code?: string }).code
        const status = code === 'approval_cross_session_forbidden' ? 403 : 400
        return ok(
          {
            ok: false,
            ...(code ? { code } : {}),
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        )
      }
    },
  },
  {
    method: 'POST',
    pattern: '/agent/ask-user',
    policy: 'owner_or_cli_no_operator',
    handler: async ({ manager, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const body = bodyRecord(request.body) as {
        sessionId?: unknown
        questions?: unknown
        timeoutMs?: unknown
      }
      if (!Array.isArray(body.questions) || body.questions.length === 0) {
        return ok({ ok: false, error: 'questions is required' }, 400)
      }
      const bodySessionId =
        typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
      const headerSessionId = request.sessionId?.trim() || undefined
      if (auth.isCliAuthenticated && !headerSessionId && !extSessionId) {
        return ok(
          {
            ok: false,
            code: 'ask_user_missing_session',
            error: 'CLI 调用发起交互提问必须携带有效会话上下文',
          },
          400,
        )
      }
      if (
        auth.isCliAuthenticated &&
        bodySessionId &&
        headerSessionId &&
        bodySessionId !== headerSessionId
      ) {
        return ok(
          {
            ok: false,
            code: 'ask_user_cross_session_forbidden',
            error: '禁止跨会话代发交互提问卡片',
          },
          403,
        )
      }
      const rawSessionId = auth.isCliAuthenticated
        ? headerSessionId || bodySessionId
        : bodySessionId || headerSessionId
      try {
        const res = await manager.agentAskUser(
          {
            ...(rawSessionId ? { sessionId: rawSessionId } : {}),
            ...(extSessionId ? { externalSessionId: extSessionId } : {}),
            questions: body.questions,
            ...(typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
              ? { timeoutMs: body.timeoutMs }
              : {}),
            ...(request.signal ? { signal: request.signal } : {}),
          },
          { enforceCliScope: auth.isCliAuthenticated },
        )
        return ok({ ok: true, ...res })
      } catch (err) {
        const code = (err as { code?: string }).code
        const status = code === 'ask_user_cross_session_forbidden' ? 403 : 400
        return ok(
          {
            ok: false,
            ...(code ? { code } : {}),
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        )
      }
    },
  },
  {
    method: 'GET',
    pattern: '/agent/history',
    policy: 'owner_or_cli',
    handler: async ({ manager, url, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const querySessionId = url.searchParams.get('sessionId') ?? undefined
      const botId = url.searchParams.get('botId') ?? undefined
      const chatId = url.searchParams.get('chatId') ?? undefined
      const threadId = url.searchParams.get('threadId') ?? undefined
      const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined
      const scope = resolveCliCallerScope(manager, request, auth, {
        ...(querySessionId ? { rawSessionId: querySessionId } : {}),
      })
      assertCliHistoryScope(scope, {
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
      })
      const sessionId = resolveScopedRequestSessionId(request, querySessionId, {
        isPrivileged: scope.isPrivileged,
        isCliAuthenticated: auth.isCliAuthenticated,
      })
      const result = await manager.agentHistory({
        ...(sessionId ? { sessionId } : {}),
        ...(extSessionId ? { externalSessionId: extSessionId } : {}),
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(limit && Number.isFinite(limit) ? { limit } : {}),
      })
      return ok({ ok: true, ...result })
    },
  },
  {
    method: 'GET',
    pattern: '/agent/messages/:messageId',
    policy: 'owner_or_cli',
    handler: async ({ manager, url, request, params, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const querySessionId = url.searchParams.get('sessionId') ?? undefined
      const botId = url.searchParams.get('botId') ?? undefined
      const downloadResources = url.searchParams.get('download') === '1'
      const includeRaw = url.searchParams.get('raw') === '1'
      const scope = resolveCliCallerScope(manager, request, auth, {
        ...(querySessionId ? { rawSessionId: querySessionId } : {}),
      })
      assertCliMessageScopeBefore(scope, botId)
      const sessionId = resolveScopedRequestSessionId(request, querySessionId, {
        isPrivileged: scope.isPrivileged,
        isCliAuthenticated: auth.isCliAuthenticated,
      })
      const detail = await manager.agentGetMessage({
        ...(sessionId ? { sessionId } : {}),
        ...(extSessionId ? { externalSessionId: extSessionId } : {}),
        ...(botId ? { botId } : {}),
        messageId: params.messageId!,
        downloadResources,
        includeRaw,
      })
      assertCliMessageScopeAfter(scope, detail)
      if (!detail) {
        return ok({ ok: false, error: 'message_not_found' }, 404)
      }
      return ok({ ok: true, message: detail })
    },
  },
  {
    method: 'POST',
    pattern: '/agent/schedules',
    policy: 'owner_or_cli',
    handler: async ({ manager, request, auth }) => {
      const extSessionId = request.externalSessionId?.trim() || undefined
      const body = bodyRecord(request.body) as {
        sessionId?: string
        title?: string
        prompt?: string
        timing?: ScheduleCreateInputLike['timing']
        cwd?: string
        agentPreset?: string
        botId?: string
        chatId?: string
        deliveryMode?: LarkScheduleDeliveryMode
        notifyOn?: LarkScheduleNotifyOn
        skipNonWorkdays?: boolean
        runAsUnionId?: string
        delegateCreatorIdentity?: unknown
      }
      const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
      if (body.delegateCreatorIdentity === true && !isPrivileged) {
        return ok(
          {
            ok: false,
            code: 'delegate_identity_override_forbidden',
            error:
              '普通会话中禁止自设定时任务的同机协作执行身份透传（delegateCreatorIdentity）；请由管理员或在控制台显式开启',
          },
          403,
        )
      }
      if (!body.title?.trim() || !body.prompt?.trim() || !body.timing) {
        return ok({ ok: false, error: 'title, prompt and timing are required' }, 400)
      }
      const sessionId = resolveScopedRequestSessionId(
        request,
        typeof body.sessionId === 'string' ? body.sessionId : undefined,
        { isPrivileged, isCliAuthenticated: auth.isCliAuthenticated },
      )
      const created = await manager.agentCreateSchedule({
        ...(sessionId ? { sessionId } : {}),
        ...(extSessionId ? { externalSessionId: extSessionId } : {}),
        title: body.title.trim(),
        prompt: body.prompt.trim(),
        timing: body.timing,
        ...(body.cwd ? { cwd: body.cwd } : {}),
        ...(body.agentPreset ? { agentPreset: body.agentPreset } : {}),
        ...(body.botId ? { botId: body.botId } : {}),
        ...(body.chatId ? { chatId: body.chatId } : {}),
        ...(body.deliveryMode ? { deliveryMode: body.deliveryMode } : {}),
        ...(body.notifyOn ? { notifyOn: body.notifyOn } : {}),
        ...(typeof body.skipNonWorkdays === 'boolean'
          ? { skipNonWorkdays: body.skipNonWorkdays }
          : {}),
        ...(typeof body.runAsUnionId === 'string' && body.runAsUnionId.trim()
          ? { runAsUnionId: body.runAsUnionId.trim(), allowExplicitRunAs: isPrivileged }
          : {}),
        ...(body.delegateCreatorIdentity === true ? { delegateCreatorIdentity: true } : {}),
        ...(isPrivileged ? { bypassCliScope: true } : {}),
      })
      return ok({ ok: true, ...created }, 201)
    },
  },
  {
    method: ['PATCH', 'PUT'],
    pattern: '/agent/schedules/:scheduleId',
    policy: 'owner_or_cli_no_operator',
    handler: async ({ manager, request, params, auth, url }) => {
      const body = bodyRecord(request.body) as {
        sessionId?: unknown
        title?: unknown
        prompt?: unknown
        timing?: ScheduleCreateInputLike['timing']
        cwd?: unknown
        agentPreset?: unknown
        active?: unknown
        delegateCreatorIdentity?: unknown
      }
      const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
      if (body.delegateCreatorIdentity === true && !isPrivileged) {
        return ok(
          {
            ok: false,
            code: 'delegate_identity_override_forbidden',
            error:
              '普通会话中禁止自设定时任务的同机协作执行身份透传（delegateCreatorIdentity）；请由管理员或在控制台显式开启',
          },
          403,
        )
      }
      if (body.active !== undefined && typeof body.active !== 'boolean') {
        return ok({ ok: false, error: 'active must be a boolean' }, 400)
      }
      const scheduleId = params.scheduleId!
      const wantsDelegatePatch =
        isPrivileged && typeof body.delegateCreatorIdentity === 'boolean'
      const existingBinding = wantsDelegatePatch
        ? manager.store.getScheduleBinding(scheduleId)
        : undefined
      if (wantsDelegatePatch && !existingBinding) {
        return ok({ ok: false, code: 'schedule_not_found', error: '定时任务绑定不存在' }, 404)
      }
      if (
        wantsDelegatePatch &&
        body.delegateCreatorIdentity === true &&
        !existingBinding?.runAsUnionId?.trim() &&
        !existingBinding?.createdByUnionId?.trim()
      ) {
        return ok(
          {
            ok: false,
            code: 'delegate_identity_requires_explicit_member',
            error: DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR,
          },
          400,
        )
      }
      const rawSessionId = resolveScopedRequestSessionId(
        request,
        typeof body.sessionId === 'string' ? body.sessionId : undefined,
        { isPrivileged, isCliAuthenticated: auth.isCliAuthenticated },
        url.searchParams.get('sessionId') ?? undefined,
      )
      const hasRuleUpdates =
        typeof body.title === 'string' ||
        typeof body.prompt === 'string' ||
        body.timing !== undefined ||
        typeof body.cwd === 'string' ||
        typeof body.agentPreset === 'string' ||
        typeof body.active === 'boolean'
      let updatedPayload: Record<string, unknown> = { ok: true }
      if (hasRuleUpdates || !wantsDelegatePatch) {
        const updated = await manager.agentUpdateSchedule(
          scheduleId,
          {
            ...(rawSessionId ? { sessionId: rawSessionId } : {}),
            ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
            ...(body.timing !== undefined ? { timing: body.timing } : {}),
            ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
            ...(typeof body.agentPreset === 'string' ? { agentPreset: body.agentPreset } : {}),
            ...(typeof body.active === 'boolean' ? { active: body.active } : {}),
          },
          { enforceCliScope: auth.isCliAuthenticated && !isPrivileged },
        )
        if (!updated.ok) {
          const status =
            updated.code === 'schedule_not_found'
              ? 404
              : updated.code === 'schedule_conflict'
                ? 409
                : 400
          return ok(updated, status)
        }
        updatedPayload = updated as Record<string, unknown>
      }
      if (wantsDelegatePatch && existingBinding) {
        const binding = manager.store.upsertScheduleBinding({
          ...existingBinding,
          delegateCreatorIdentity: body.delegateCreatorIdentity === true,
        })
        void manager.schedules?.refreshScheduleContextCache?.().catch(() => {})
        return ok({ ...updatedPayload, binding })
      }
      return ok(updatedPayload)
    },
  },
  {
    method: 'DELETE',
    pattern: '/agent/schedules/:scheduleId',
    policy: 'owner_or_cli_no_operator',
    handler: async ({ manager, request, params, auth, url }) => {
      const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
      const rawSessionId = resolveScopedRequestSessionId(
        request,
        url.searchParams.get('sessionId') ?? undefined,
        { isPrivileged, isCliAuthenticated: auth.isCliAuthenticated },
      )
      const deleted = await manager.agentDeleteSchedule(params.scheduleId!, {
        ...(rawSessionId ? { sessionId: rawSessionId } : {}),
        ...(request.externalSessionId ? { externalSessionId: request.externalSessionId } : {}),
        enforceCliScope: auth.isCliAuthenticated && !isPrivileged,
      })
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
]
