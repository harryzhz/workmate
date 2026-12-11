import type { ObservabilityWindow } from '../observability-types.js'
import { readSessionPreview, type SessionPreviewPayload } from '../session-preview.js'
import { isSyntheticDreamRecordId } from '../types.js'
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
    method: 'GET',
    pattern: '/bindings',
    policy: 'owner_or_cli',
    handler: ({ manager }) => {
      const bindings = manager.store.listBindings().map((b) => ({
        ...b,
        sessionUrl: manager.sessionWebUrl(b.sessionId),
      }))
      const dreamSessions = (manager.store.listDreamSessions?.() ?? []).map((s) => ({
        ...s,
        ...(isSyntheticDreamRecordId(s.sessionId)
          ? {}
          : { sessionUrl: manager.sessionWebUrl(s.sessionId, { allowGuestViewer: false }) }),
      }))
      const triageSessions = (manager.store.listTriageSessions?.() ?? []).map((s) => ({
        ...s,
        sessionUrl: manager.sessionWebUrl(s.sessionId, { allowGuestViewer: false }),
      }))
      return ok({
        ok: true,
        bindings,
        dreamSessions,
        triageSessions,
        archivedSessionIds: manager.listArchivedSessionIds(),
      })
    },
  },
  {
    method: 'GET',
    pattern: '/dream-sessions',
    policy: 'owner_or_cli',
    handler: ({ manager, url }) => {
      const botId = url.searchParams.get('botId')?.trim() || undefined
      const dreamSessions = (manager.store.listDreamSessions?.(botId) ?? []).map((s) => ({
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
    policy: 'console_admin',
    handler: async ({ ctx, params, url }) => {
      const sessionId = params.sessionId?.trim() ?? ''
      if (!sessionId) {
        return ok({ ok: false, error: 'session_id_required' }, 400)
      }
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
    policy: 'console_admin',
    handler: async ({ ctx, request }) => {
      const body = bodyRecord(request.body)
      if (!Array.isArray(body.sessionIds)) {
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
    policy: 'console_admin',
    handler: ({ manager, url }) => {
      const botId = url.searchParams.get('botId')?.trim() || undefined
      const teamId = url.searchParams.get('teamId')?.trim() || undefined
      const chatId = url.searchParams.get('chatId')?.trim() || undefined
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
        ...(botId ? { botId } : {}),
        ...(teamId ? { teamId } : {}),
        ...(chatId ? { chatId } : {}),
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
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const taskKey = params.taskKey?.trim() ?? ''
      if (!taskKey) {
        return ok({ ok: false, error: 'task_key_required' }, 400)
      }
      const task = manager.getCollabTaskDetail(taskKey)
      if (!task) {
        return ok({ ok: false, error: 'collab_task_not_found' }, 404)
      }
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
    handler: ({ manager, url }) => {
      const traceId = url.searchParams.get('traceId')?.trim()
      if (traceId) {
        return ok({ ok: true, events: manager.store.listEventsByTrace(traceId) })
      }
      const limit = Number(url.searchParams.get('limit') ?? 100)
      return ok({ ok: true, events: manager.store.listEvents(limit) })
    },
  },
]
