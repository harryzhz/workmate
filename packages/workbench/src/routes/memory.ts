import {
  LarkMemoryConfidenceSchema,
  LarkMemoryScopeSchema,
  LarkMemoryStatusSchema,
  LarkMemoryTypeSchema,
  type LarkMemoryConfidence,
  type LarkMemoryScope,
  type LarkMemoryStatus,
  type LarkMemoryType,
} from '@workmate/channel-lark'
import {
  SessionIdentityError,
  type LarkBridgeManager,
  type ResolvedCliSessionIdentity,
} from '../bridge-manager.js'
import type { MemorySortBy } from '../storage/memory-search.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

function parseOptionalBooleanParam(raw: string | null): boolean | undefined {
  if (!raw) return undefined
  const norm = raw.trim().toLowerCase()
  if (norm === '1' || norm === 'true') return true
  if (norm === '0' || norm === 'false') return false
  return undefined
}

function parseOptionalSortBy(raw: string | null): MemorySortBy | undefined {
  if (!raw) return undefined
  const norm = raw.trim().toLowerCase()
  if (norm === 'priority' || norm === 'recent' || norm === 'recall') return norm
  return undefined
}

function parseOptionalEnum<T extends string>(
  raw: unknown,
  parse: (v: unknown) => T,
): T | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  return parse(raw.trim())
}

function parseTagsInput(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string')
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return undefined
}

function resolveMemorySessionIdentity(
  manager: LarkBridgeManager,
  rawSessionId?: string,
  externalSessionId?: string,
): ResolvedCliSessionIdentity {
  if (typeof manager.resolveCliSessionIdentity === 'function') {
    return manager.resolveCliSessionIdentity(rawSessionId, externalSessionId)
  }
  const trimmed = rawSessionId?.trim() || undefined
  const extTrimmed = externalSessionId?.trim() || undefined
  const provided = Boolean(trimmed || extTrimmed)
  if (!provided) return { provided: false, unresolved: false }
  const effectiveRaw = trimmed ?? `ext:${extTrimmed!}`
  const canonical =
    typeof manager.resolveCliSessionId === 'function'
      ? manager.resolveCliSessionId(effectiveRaw)
      : trimmed && !trimmed.startsWith('ext:')
        ? trimmed
        : undefined
  return {
    ...(canonical ? { canonicalSessionId: canonical } : {}),
    provided: true,
    unresolved: !canonical,
    rawSessionId: effectiveRaw,
    ...(extTrimmed ? { externalSessionId: extTrimmed } : {}),
  }
}

interface SessionContextHints {
  readonly bound: boolean
  readonly source?: string
  readonly botId?: string
  readonly chatId?: string
  readonly workingDir?: string
}

function resolveMemoryRawSessionId(
  url: URL,
  request: { readonly sessionId?: string },
): string | undefined {
  return url.searchParams.get('sessionId')?.trim() || request.sessionId?.trim() || undefined
}

function resolveSessionContextHints(
  manager: LarkBridgeManager,
  sessionId?: string,
  externalSessionId?: string,
): SessionContextHints {
  const cleanSid = sessionId?.trim()
  const cleanExt = externalSessionId?.trim()
  if (!cleanSid && !cleanExt) return { bound: false }
  const resolved = manager.resolveAgentContext(cleanSid, cleanExt) as {
    bound?: boolean
    source?: string
    botId?: string
    chatId?: string
    workingDir?: string
  }
  return {
    bound: resolved.bound === true || (resolved.bound === undefined && Boolean(resolved.botId)),
    ...(resolved.source ? { source: resolved.source } : {}),
    ...(resolved.botId ? { botId: resolved.botId } : {}),
    ...(resolved.chatId ? { chatId: resolved.chatId } : {}),
    ...(resolved.workingDir ? { workingDir: resolved.workingDir } : {}),
  }
}

function isDreamingMemoryCaller(
  manager: LarkBridgeManager,
  identity: ResolvedCliSessionIdentity,
  hints?: SessionContextHints,
): boolean {
  if (hints?.source === 'dreaming_session') return true
  const sid = identity.canonicalSessionId
  if (!sid) return false
  if (manager.dreaming?.getDreamingIdentityContext?.(sid)) return true
  return manager.store.getManagedSession?.(sid)?.trigger === 'dreaming'
}

function shouldRecordMemoryRecall(input: {
  readonly isCliAuthenticated: boolean
  readonly url: URL
  readonly manager: LarkBridgeManager
  readonly identity: ResolvedCliSessionIdentity
  readonly hints?: SessionContextHints
}): boolean {
  if (!input.isCliAuthenticated) return false
  if (input.url.searchParams.get('recordRecall') === '0') return false
  return !isDreamingMemoryCaller(input.manager, input.identity, input.hints)
}

function resolveEffectiveScopeId(
  scope: LarkMemoryScope,
  explicitScopeId: string | undefined,
  hints: { readonly chatId?: string; readonly workingDir?: string },
): string | undefined {
  if (scope === 'bot') return ''
  if (explicitScopeId?.trim()) return explicitScopeId.trim()
  if (scope === 'chat') return hints.chatId
  if (scope === 'workspace') return hints.workingDir
  return undefined
}

export const memoryRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/memory',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const memory = manager.memory
      const externalSessionId = request.externalSessionId
      const rawSessionId = resolveMemoryRawSessionId(url, request)
      const identity = resolveMemorySessionIdentity(manager, rawSessionId, externalSessionId)
      const explicitBotId = url.searchParams.get('botId')?.trim() || undefined
      const hints = identity.provided
        ? resolveSessionContextHints(manager, rawSessionId, externalSessionId)
        : { bound: false }
      if (identity.provided && !hints.bound && !explicitBotId) {
        throw new SessionIdentityError(
          'unresolved_session_context',
          `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体读取记忆；请显式指定 --bot`,
          400,
        )
      }
      const botId = explicitBotId || hints.botId
      const scope = parseOptionalEnum(url.searchParams.get('scope'), (v) =>
        LarkMemoryScopeSchema.parse(v),
      )
      const rawScopeId = url.searchParams.get('scopeId')?.trim() || undefined
      const scopeId = scope ? resolveEffectiveScopeId(scope, rawScopeId, hints) : rawScopeId
      const type = parseOptionalEnum(url.searchParams.get('type'), (v) =>
        LarkMemoryTypeSchema.parse(v),
      )
      const rawStatus = url.searchParams.get('status')?.trim()
      const status: LarkMemoryStatus | 'all' | 'history' | undefined =
        rawStatus === 'all' || rawStatus === 'history'
          ? rawStatus
          : parseOptionalEnum(rawStatus, (v) => LarkMemoryStatusSchema.parse(v))
      const pinned = parseOptionalBooleanParam(url.searchParams.get('pinned'))
      const tag = url.searchParams.get('tag')?.trim() || undefined
      const sortBy = parseOptionalSortBy(url.searchParams.get('sortBy'))
      const query = url.searchParams.get('q')?.trim() || undefined
      const limitParam = url.searchParams.get('limit')
      const limit = limitParam && Number.isFinite(Number(limitParam)) ? Number(limitParam) : undefined
      const offsetParam = url.searchParams.get('offset')
      const offset =
        offsetParam && Number.isFinite(Number(offsetParam))
          ? Math.max(0, Math.floor(Number(offsetParam)))
          : undefined

      const recordRecall =
        Boolean(query) &&
        shouldRecordMemoryRecall({
          isCliAuthenticated: auth.isCliAuthenticated,
          url,
          manager,
          identity,
          hints,
        })
      const page = memory.listPage(
        {
          ...(botId ? { botId } : {}),
          ...(scope ? { scope } : {}),
          ...(scopeId ? { scopeId } : {}),
          ...(type ? { type } : {}),
          ...(status ? { status } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(tag ? { tag } : {}),
          ...(sortBy ? { sortBy } : {}),
          ...(query ? { query } : {}),
          ...(limit ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
        },
        { recordRecall },
      )
      return ok({
        ok: true,
        ...(botId ? { botId, markdownPath: memory.memoryMarkdownPath(botId) } : {}),
        entries: page.entries,
        total: page.total,
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
      })
    },
  },
  {
    method: 'GET',
    pattern: '/memory/facets',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request }) => {
      const memory = manager.memory
      const externalSessionId = request.externalSessionId
      const rawSessionId = resolveMemoryRawSessionId(url, request)
      const identity = resolveMemorySessionIdentity(manager, rawSessionId, externalSessionId)
      const explicitBotId = url.searchParams.get('botId')?.trim() || undefined
      const hints = identity.provided
        ? resolveSessionContextHints(manager, rawSessionId, externalSessionId)
        : { bound: false }
      if (identity.provided && !hints.bound && !explicitBotId) {
        throw new SessionIdentityError(
          'unresolved_session_context',
          `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体读取记忆统计；请显式指定 --bot`,
          400,
        )
      }
      const botId = explicitBotId || hints.botId
      const facets = memory.getFacets(botId)
      return ok({
        ok: true,
        ...(botId ? { botId, markdownPath: memory.memoryMarkdownPath(botId) } : {}),
        facets,
      })
    },
  },
  {
    method: 'POST',
    pattern: '/memory/verify',
    policy: 'owner_or_cli',
    handler: ({ manager, request, auth }) => {
      const memory = manager.memory
      const body = bodyRecord(request.body)
      const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined
      const identity = resolveMemorySessionIdentity(manager, rawSessionId, request.externalSessionId)
      const explicitBotId = typeof body.botId === 'string' ? body.botId.trim() || undefined : undefined
      const hints = identity.provided
        ? resolveSessionContextHints(manager, rawSessionId, request.externalSessionId)
        : { bound: false }
      if (identity.provided && !hints.bound && !explicitBotId) {
        throw new SessionIdentityError(
          'unresolved_session_context',
          `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体核验记忆；请显式指定 --bot`,
          400,
        )
      }
      const botId = explicitBotId || hints.botId
      if (auth.isCliAuthenticated && !botId) {
        return ok({ ok: false, error: 'botId is required' }, 400)
      }
      if (botId && !manager.store.getBot(botId)) {
        return ok({ ok: false, error: `bot "${botId}" not found` }, 404)
      }

      const rawIds = body.ids
      const ids: string[] = Array.isArray(rawIds)
        ? rawIds.filter((v): v is string => typeof v === 'string').map((s) => s.trim()).filter(Boolean)
        : typeof rawIds === 'string'
          ? rawIds.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
          : []
      if (ids.length === 0) {
        return ok({ ok: false, error: 'ids is required' }, 400)
      }
      if (ids.length > 200) {
        return ok({ ok: false, error: 'too many ids (max 200)' }, 400)
      }

      try {
        const result = memory.verify(ids, ...(botId ? [{ botId }] : []))
        return ok({
          ok: true,
          ...result,
          ...(botId ? { botId, markdownPath: memory.memoryMarkdownPath(botId) } : {}),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const status = msg.includes('禁止跨智能体') ? 403 : 400
        return ok({ ok: false, error: msg }, status)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/memory/:id',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth, params }) => {
      const rawSessionId = resolveMemoryRawSessionId(url, request)
      const identity = resolveMemorySessionIdentity(manager, rawSessionId, request.externalSessionId)
      const hints = identity.provided
        ? resolveSessionContextHints(manager, rawSessionId, request.externalSessionId)
        : undefined
      const recordRecall = shouldRecordMemoryRecall({
        isCliAuthenticated: auth.isCliAuthenticated,
        url,
        manager,
        identity,
        hints,
      })
      const includeLineage = url.searchParams.get('includeLineage') === '1'
      const entry = manager.memory.get(params.id!, { recordRecall })
      if (!entry) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      if (!includeLineage) {
        return ok({ ok: true, entry })
      }
      const predecessors = manager.memory.listPredecessors(entry.id)
      const replacementEntry = entry.supersededBy
        ? manager.memory.get(entry.supersededBy, { recordRecall: false })
        : undefined
      return ok({
        ok: true,
        entry,
        predecessors,
        ...(replacementEntry ? { replacementEntry } : {}),
      })
    },
  },
  {
    method: 'POST',
    pattern: '/memory',
    policy: 'owner_or_cli',
    handler: ({ manager, request }) => {
      const memory = manager.memory
      const body = bodyRecord(request.body)
      const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined
      const identity = resolveMemorySessionIdentity(manager, rawSessionId, request.externalSessionId)
      const sessionId = identity.canonicalSessionId
      const explicitBotId = typeof body.botId === 'string' ? body.botId.trim() || undefined : undefined
      const hints = identity.provided
        ? resolveSessionContextHints(manager, rawSessionId, request.externalSessionId)
        : { bound: false }
      if (identity.provided && !hints.bound && !explicitBotId) {
        throw new SessionIdentityError(
          'unresolved_session_context',
          `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体写入记忆；请显式指定 --bot`,
          400,
        )
      }
      const botId = explicitBotId || hints.botId || ''
      if (!botId) {
        return ok({ ok: false, error: 'botId is required' }, 400)
      }
      if (!manager.store.getBot(botId)) {
        return ok({ ok: false, error: `bot "${botId}" not found` }, 404)
      }

      const scope: LarkMemoryScope =
        parseOptionalEnum(body.scope, (v) => LarkMemoryScopeSchema.parse(v)) ?? 'bot'
      const scopeId = resolveEffectiveScopeId(
        scope,
        typeof body.scopeId === 'string' ? body.scopeId : undefined,
        hints,
      )
      const type: LarkMemoryType = LarkMemoryTypeSchema.parse(body.type)
      const title = typeof body.title === 'string' ? body.title : ''
      const content = typeof body.content === 'string' ? body.content : ''
      const tags = parseTagsInput(body.tags)
      const confidence: LarkMemoryConfidence | undefined = parseOptionalEnum(body.confidence, (v) =>
        LarkMemoryConfidenceSchema.parse(v),
      )
      const pinned = typeof body.pinned === 'boolean' ? body.pinned : undefined
      const supersedesId =
        typeof body.supersedesId === 'string' && body.supersedesId.trim()
          ? body.supersedesId.trim()
          : undefined
      const supersedeReason =
        typeof body.supersedeReason === 'string' && body.supersedeReason.trim()
          ? body.supersedeReason.trim()
          : undefined

      const outcome = memory.upsert({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        botId,
        scope,
        ...(scopeId !== undefined ? { scopeId } : {}),
        type,
        title,
        content,
        ...(tags !== undefined ? { tags } : {}),
        ...(confidence ? { confidence } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        ...(sessionId ? { sourceSessionId: sessionId } : {}),
        ...(supersedesId ? { supersedesId } : {}),
        ...(supersedeReason ? { supersedeReason } : {}),
      })
      return ok(
        {
          ok: true,
          action: outcome.action,
          entry: outcome.entry,
          ...(outcome.supersededEntry ? { supersededEntry: outcome.supersededEntry } : {}),
          markdownPath: memory.memoryMarkdownPath(botId),
        },
        outcome.action === 'created' ? 201 : 200,
      )
    },
  },
  {
    method: 'PUT',
    pattern: '/memory/:id',
    policy: 'owner_or_cli',
    handler: ({ manager, request, params }) => {
      const body = bodyRecord(request.body)
      const scope = parseOptionalEnum(body.scope, (v) => LarkMemoryScopeSchema.parse(v))
      const type = parseOptionalEnum(body.type, (v) => LarkMemoryTypeSchema.parse(v))
      const confidence = parseOptionalEnum(body.confidence, (v) =>
        LarkMemoryConfidenceSchema.parse(v),
      )
      const status = parseOptionalEnum(body.status, (v) => LarkMemoryStatusSchema.parse(v))
      const tags = parseTagsInput(body.tags)

      const updated = manager.memory.update(params.id!, {
        ...(scope ? { scope } : {}),
        ...(typeof body.scopeId === 'string' ? { scopeId: body.scopeId } : {}),
        ...(type ? { type } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.content === 'string' ? { content: body.content } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(confidence ? { confidence } : {}),
        ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
        ...(status ? { status } : {}),
        ...(typeof body.verified === 'boolean' ? { verified: body.verified } : {}),
      })
      if (!updated) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      return ok({ ok: true, entry: updated })
    },
  },
  {
    method: 'POST',
    pattern: '/memory/:id/supersede',
    policy: 'owner_or_cli',
    handler: ({ manager, request, params }) => {
      const memory = manager.memory
      const memoryId = params.id!
      const body = bodyRecord(request.body)
      const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
      if (!reason) {
        return ok({ ok: false, error: 'reason is required' }, 400)
      }
      const existing = memory.get(memoryId, { recordRecall: false })
      if (!existing) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      const hasReplacement =
        typeof body.title === 'string' &&
        body.title.trim().length > 0 &&
        typeof body.content === 'string' &&
        body.content.trim().length > 0
      const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined
      const identity = resolveMemorySessionIdentity(manager, rawSessionId, request.externalSessionId)
      const sessionId = identity.canonicalSessionId
      const tags = parseTagsInput(body.tags)
      const scope = parseOptionalEnum(body.scope, (v) => LarkMemoryScopeSchema.parse(v))
      const confidence = parseOptionalEnum(body.confidence, (v) =>
        LarkMemoryConfidenceSchema.parse(v),
      )

      const outcome = memory.supersede(memoryId, {
        reason,
        ...(hasReplacement
          ? {
              replacement: {
                type:
                  parseOptionalEnum(body.type, (v) => LarkMemoryTypeSchema.parse(v)) ??
                  existing.type,
                title: String(body.title),
                content: String(body.content),
                ...(scope ? { scope } : {}),
                ...(typeof body.scopeId === 'string' ? { scopeId: body.scopeId } : {}),
                ...(tags !== undefined ? { tags } : {}),
                ...(confidence ? { confidence } : {}),
                ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
                ...(sessionId ? { sourceSessionId: sessionId } : {}),
              },
            }
          : {}),
      })
      if (!outcome) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      return ok({
        ok: true,
        oldEntry: outcome.oldEntry,
        ...(outcome.replacementEntry ? { replacementEntry: outcome.replacementEntry } : {}),
      })
    },
  },
  {
    method: 'DELETE',
    pattern: '/memory/:id',
    policy: (url) =>
      url.searchParams.get('hard') === '1' ? 'console_admin_destructive' : 'owner_or_cli',
    destructiveApproval: ({ params }) => ({
      toolName: 'console-admin:hard-delete-memory',
      reason: `永久硬删除长期记忆条目 ${params.id ?? ''}`,
    }),
    handler: ({ manager, url, params }) => {
      const memory = manager.memory
      const memoryId = params.id!
      const hard = url.searchParams.get('hard') === '1'
      if (hard) {
        const deleted = memory.deleteHard(memoryId)
        if (!deleted) {
          return ok({ ok: false, error: 'memory_not_found' }, 404)
        }
        return ok({ ok: true, deleted: true, entry: deleted })
      }
      const reason = url.searchParams.get('reason')?.trim() || undefined
      const archived = memory.archive(memoryId, reason)
      if (!archived) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      return ok({ ok: true, archived: true, entry: archived })
    },
  },
]
