import { appsScope } from '../apps.js'
import type { ObservabilityWindow } from '../observability-types.js'
import { readSessionPreview, type SessionPreviewPayload } from '../session-preview.js'
import { isSyntheticDreamRecordId } from '../types.js'
import {
  assertScopedCollabTaskDetailAccess,
  assertScopedSessionPreviewAccess,
  filterBindingsForCliScope,
  filterEventsForCliScope,
  resolveCliCallerScope,
  resolveScopedCollabTaskListAccess,
} from './cli-scope.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

const MAX_BATCH_PREVIEW_SESSION_IDS = 12

function parseCollabTaskWindow(raw: string | null): ObservabilityWindow | undefined {
  const clean = raw?.trim()
  if (clean === '24h' || clean === '7d' || clean === '30d' || clean === '90d') {
    return clean
  }
  return undefined
}

export const sessionRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'POST',
    pattern: '/sessions/:sessionId/apps/:seq',
    policy: 'owner',
    maxBodyBytes: 2048,
    handler: async ({ manager, params, request }) => {
      const seq = Number(params.seq)
      if (!Number.isSafeInteger(seq) || seq < 0) return ok({ error: '无效回答' }, 400)
      return ok(await manager.appsAnswers.owner(params.sessionId ?? '', seq, bodyRecord(request.body), request.signal))
    },
  },
  {
    method: 'GET',
    pattern: '/sessions/:sessionId/apps',
    policy: 'owner',
    handler: ({ manager, params }) => {
      const id = params.sessionId ?? ''
      const binding = manager.store.getBindingBySessionId(id)
      const managed = manager.store.getManagedSession(id)
      const owner = binding ?? managed
      if (!owner || owner.sessionId !== id || (managed && (managed.sessionId !== id ||
          managed.botId !== owner.botId || managed.chatId !== owner.chatId))) {
        return ok({ ok: true, scope: null, answers: [] })
      }
      const origin = {
        botId: owner.botId, chatId: owner.chatId, larkAppId: binding?.larkAppId,
        chatType: binding?.chatType ?? (owner.trigger === 'p2p' ? 'p2p' : 'group'),
      }
      const scope = appsScope(manager.store.getBot(owner.botId), id, origin, manager.store)
      return ok({ ok: true, scope, answers: scope ? manager.appsAnswers.answers(id) : [] })
    },
  },
  {
    method: 'GET',
    pattern: '/bindings',
    policy: 'owner_or_cli',
    handler: ({ manager, request, auth }) => {
      const scope = resolveCliCallerScope(manager, request, auth)
      const scoped = filterBindingsForCliScope(scope, {
        bindings: manager.store.listBindings(),
        dreamSessions: manager.store.listDreamSessions?.() ?? [],
        triageSessions: manager.store.listTriageSessions?.() ?? [],
        archivedSessionIds: manager.listArchivedSessionIds(),
      })
      const bindings = scoped.bindings.map((b) => ({
        ...b,
        sessionUrl: manager.sessionWebUrl(b.sessionId),
      }))
      const dreamSessions = scoped.dreamSessions.map((s) => ({
        ...s,
        ...(isSyntheticDreamRecordId(s.sessionId)
          ? {}
          : { sessionUrl: manager.sessionWebUrl(s.sessionId, { allowGuestViewer: false }) }),
      }))
      const triageSessions = scoped.triageSessions.map((s) => ({
        ...s,
        sessionUrl: manager.sessionWebUrl(s.sessionId, { allowGuestViewer: false }),
      }))
      return ok({
        ok: true,
        bindings,
        dreamSessions,
        triageSessions,
        archivedSessionIds: scoped.archivedSessionIds,
      })
    },
  },
  {
    method: 'GET',
    pattern: '/dream-sessions',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const requestedBotId = url.searchParams.get('botId')?.trim() || undefined
      const scope = resolveCliCallerScope(manager, request, auth)
      let effectiveBotId = requestedBotId
      if (scope.enforced) {
        if (scope.unresolved || !scope.botId) {
          return ok({ ok: true, dreamSessions: [] })
        }
        if (requestedBotId && requestedBotId !== scope.botId) {
          return ok({ ok: true, dreamSessions: [] })
        }
        effectiveBotId = scope.botId
      }
      const dreamSessions = (manager.store.listDreamSessions?.(effectiveBotId) ?? []).map((s) => ({
        ...s,
        ...(isSyntheticDreamRecordId(s.sessionId)
          ? {}
          : { sessionUrl: manager.sessionWebUrl(s.sessionId, { allowGuestViewer: false }) }),
      }))
      return ok({ ok: true, dreamSessions })
    },
  },
  {
    method: 'GET',
    pattern: '/sessions/:sessionId/preview',
    policy: 'ops_read',
    handler: async ({ ctx, manager, params, url, request, auth }) => {
      const sessionId = params.sessionId?.trim() ?? ''
      if (!sessionId) {
        return ok({ ok: false, error: 'session_id_required' }, 400)
      }
      const denied = assertScopedSessionPreviewAccess(manager, request, auth, [sessionId])
      if (denied) return denied
      const rawMax = url.searchParams.get('maxEvents')
      const parsedMax = rawMax !== null && rawMax.trim() !== '' ? Number(rawMax) : undefined
      const preview = await readSessionPreview(ctx, sessionId, {
        ...(parsedMax !== undefined && Number.isFinite(parsedMax) ? { maxEvents: parsedMax } : {}),
      })
      return ok({ ok: true, preview })
    },
  },
  {
    method: 'POST',
    pattern: '/sessions/batch-preview',
    policy: 'ops_read',
    handler: async ({ ctx, manager, request, auth }) => {
      const body = bodyRecord(request.body)
      if (!Array.isArray(body.sessionIds)) {
        const preDenied = assertScopedSessionPreviewAccess(manager, request, auth, [])
        if (preDenied) return preDenied
        return ok({ ok: false, error: 'session_ids_required' }, 400)
      }
      const uniqueIds: string[] = []
      const seen = new Set<string>()
      for (const rawId of body.sessionIds) {
        if (typeof rawId !== 'string') continue
        const clean = rawId.trim()
        if (!clean || seen.has(clean)) continue
        seen.add(clean)
        uniqueIds.push(clean)
      }
      const denied = assertScopedSessionPreviewAccess(manager, request, auth, uniqueIds)
      if (denied) return denied
      if (uniqueIds.length > MAX_BATCH_PREVIEW_SESSION_IDS) {
        return ok(
          {
            ok: false,
            error: 'too_many_session_ids',
            max: MAX_BATCH_PREVIEW_SESSION_IDS,
          },
          400,
        )
      }
      const rawMax = body.maxEvents
      const maxEvents =
        typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : undefined
      const previews: Record<string, SessionPreviewPayload> = {}
      const entries = await Promise.all(
        uniqueIds.map(async (sid) => {
          const preview = await readSessionPreview(ctx, sid, {
            ...(maxEvents !== undefined ? { maxEvents } : {}),
          })
          return [sid, preview] as const
        }),
      )
      for (const [sid, preview] of entries) {
        previews[sid] = preview
      }
      return ok({ ok: true, previews })
    },
  },
  {
    method: 'GET',
    pattern: '/collab/tasks',
    policy: 'ops_read',
    handler: ({ manager, url, request, auth }) => {
      const requestedBotId = url.searchParams.get('botId')?.trim() || undefined
      const teamId = url.searchParams.get('teamId')?.trim() || undefined
      const requestedChatId = url.searchParams.get('chatId')?.trim() || undefined
      const scopedAccess = resolveScopedCollabTaskListAccess(manager, request, auth, {
        ...(requestedBotId ? { botId: requestedBotId } : {}),
        ...(requestedChatId ? { chatId: requestedChatId } : {}),
      })
      if (!scopedAccess.ok) {
        return scopedAccess.response
      }
      const rawStatus = url.searchParams.get('status')?.trim()
      const status = rawStatus === 'active' || rawStatus === 'all' ? rawStatus : undefined
      const window = parseCollabTaskWindow(url.searchParams.get('window'))
      const q = url.searchParams.get('q')?.trim() || undefined
      const rawLimit = url.searchParams.get('limit')
      const parsedLimit = rawLimit !== null && rawLimit.trim() !== '' ? Number(rawLimit) : undefined
      const limit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(Math.floor(parsedLimit), 100)
          : undefined
      const result = manager.listCollabTasks({
        ...(scopedAccess.botId ? { botId: scopedAccess.botId } : {}),
        ...(teamId ? { teamId } : {}),
        ...(scopedAccess.chatId ? { chatId: scopedAccess.chatId } : {}),
        ...(status ? { status } : {}),
        ...(window ? { window } : {}),
        ...(q ? { q } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      return ok({ ok: true, ...result })
    },
  },
  {
    method: 'GET',
    pattern: '/collab/tasks/:taskKey',
    policy: 'ops_read',
    handler: ({ manager, params, request, auth }) => {
      const taskKey = params.taskKey?.trim() ?? ''
      if (!taskKey) {
        return ok({ ok: false, error: 'task_key_required' }, 400)
      }
      const preDenied = assertScopedCollabTaskDetailAccess(manager, request, auth, taskKey, undefined)
      if (preDenied) return preDenied
      const task = manager.getCollabTaskDetail(taskKey)
      if (!task) {
        return ok({ ok: false, error: 'collab_task_not_found' }, 404)
      }
      const postDenied = assertScopedCollabTaskDetailAccess(manager, request, auth, taskKey, task)
      if (postDenied) return postDenied
      return ok({ ok: true, task })
    },
  },
  {
    method: 'DELETE',
    pattern: '/dream-sessions/:sessionId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const sessionId = params.sessionId!
      const target = manager.store.listDreamSessions?.().find((s) => s.sessionId === sessionId)
      if (target?.status === 'running') {
        return ok({ ok: false, error: 'dream_session_running' }, 400)
      }
      const deleted = manager.store.deleteDreamSession?.(sessionId) ?? false
      return ok({ ok: deleted }, deleted ? 200 : 404)
    },
  },
  {
    method: 'DELETE',
    pattern: '/triage-sessions',
    policy: 'console_admin',
    handler: ({ manager, url }) => {
      const botId = url.searchParams.get('botId')?.trim() || undefined
      const deletedCount = manager.store.clearTriageSessions?.(botId) ?? 0
      return ok({ ok: true, deletedCount })
    },
  },
  {
    method: 'DELETE',
    pattern: '/triage-sessions/:sessionId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const deleted = manager.store.deleteTriageSession?.(params.sessionId!) ?? false
      return ok({ ok: deleted }, deleted ? 200 : 404)
    },
  },
  {
    method: 'POST',
    pattern: '/sessions/sweep',
    policy: 'console_admin',
    handler: async ({ manager }) => {
      const archivedCount = await manager.sweepIdleBindings()
      return ok({ ok: true, archivedCount })
    },
  },
  {
    method: 'DELETE',
    pattern: '/bindings/*routeKey',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const deleted = await manager.unbindRoute(params.routeKey!, { archive: true })
      return ok({ ok: deleted }, deleted ? 200 : 404)
    },
  },
  {
    method: 'GET',
    pattern: '/events',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const scope = resolveCliCallerScope(manager, request, auth)
      const traceId = url.searchParams.get('traceId')?.trim()
      if (traceId) {
        const events = filterEventsForCliScope(scope, manager.store.listEventsByTrace(traceId))
        return ok({ ok: true, events })
      }
      const rawLimit = Number(url.searchParams.get('limit') ?? 100)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 100
      if (scope.enforced) {
        const fetched = manager.store.listEvents(Math.max(limit * 4, 500))
        return ok({ ok: true, events: filterEventsForCliScope(scope, fetched).slice(0, limit) })
      }
      return ok({ ok: true, events: manager.store.listEvents(limit) })
    },
  },
]
