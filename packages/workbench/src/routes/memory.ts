import {
  LarkMemoryConfidenceSchema,
  LarkMemoryScopeSchema,
  LarkMemoryStatusSchema,
  LarkMemoryTypeSchema,
  normalizeMemoryScopeId,
  type LarkMemoryConfidence,
  type LarkMemoryEntry,
  type LarkMemoryScope,
  type LarkMemoryStatus,
  type LarkMemoryType,
} from '@workmate/channel-lark'
import {
  SessionIdentityError,
  type LarkBridgeManager,
  type ResolvedCliSessionIdentity,
} from '../bridge-manager.js'
import type { LarkApiResponse } from '../http-api.js'
import { canAccessPeerMemoryEntry } from '../memory-trust.js'
import { MemoryStateError } from '../storage/memory-repo.js'
import type { MemorySortBy } from '../storage/memory-search.js'
import { isPrivilegedConsoleCaller } from './admin-cli-guard.js'
import { resolveScopedRequestSessionId } from './cli-scope.js'
import {
  bodyRecord,
  ok,
  type LarkRouteDefinition,
  type ResolvedCallerAuth,
} from './router.js'

interface MemoryWireEntry extends LarkMemoryEntry {
  readonly ownerBotId: string
  readonly ownerBotName: string
  readonly isSharedFromPeer: boolean
}

function buildBotNameMap(manager: LarkBridgeManager): Map<string, string> {
  return new Map(manager.store.listBots().map((b) => [b.id, b.name]))
}

function toMemoryWireDto(
  entry: LarkMemoryEntry,
  botNamesById: ReadonlyMap<string, string>,
  viewerBotId?: string,
): MemoryWireEntry {
  const cleanViewer = viewerBotId?.trim() || undefined
  return {
    ...entry,
    ownerBotId: entry.botId,
    ownerBotName: botNamesById.get(entry.botId)?.trim() || entry.botId,
    isSharedFromPeer: Boolean(cleanViewer && entry.botId !== cleanViewer),
  }
}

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
  manager: LarkBridgeManager,
  auth: ResolvedCallerAuth,
  url: URL,
  request: { readonly sessionId?: string; readonly externalSessionId?: string },
  body?: Record<string, unknown>,
): string | undefined {
  const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
  const bodySessionId =
    body && typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined
  const querySessionId = url.searchParams.get('sessionId')?.trim() || undefined
  return resolveScopedRequestSessionId(
    request,
    bodySessionId,
    { isPrivileged, isCliAuthenticated: auth.isCliAuthenticated },
    querySessionId,
  )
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

interface ResolvedMemoryCallerScope {
  readonly identity: ResolvedCliSessionIdentity
  readonly hints: SessionContextHints
  /** Non-empty only for session-scoped Agent CLI callers (`isCliAuthenticated && !isHostOperator`). */
  readonly enforcedBotId?: string
  readonly effectiveBotId?: string
}

/**
 * Unified fail-closed caller scope enforcement across all `/memory*` endpoints:
 * - Web Owner (`isOwnerWebSession`), Host Terminal Operator (`isHostOperator`), and
 *   authorized Admin CLI Agent sessions (`isPrivilegedConsoleCaller`) may inspect or
 *   manage any bot's memory freely.
 * - Regular Agent-session CLI callers MUST resolve to a bound bot session and are
 *   strictly confined to that single bot (missing/unbound session or cross-bot
 *   `botId` / entry ownership returns HTTP 403).
 */
function resolveAndAssertMemoryCallerScope(input: {
  readonly manager: LarkBridgeManager
  readonly auth: ResolvedCallerAuth
  readonly requestSessionId?: string
  readonly rawSessionId?: string
  readonly externalSessionId?: string
  readonly explicitBotId?: string
  readonly actionLabel: string
}): { readonly ok: true; readonly scope: ResolvedMemoryCallerScope } | { readonly ok: false; readonly response: LarkApiResponse } {
  const identity = resolveMemorySessionIdentity(
    input.manager,
    input.rawSessionId,
    input.externalSessionId,
  )
  const hints = identity.provided
    ? resolveSessionContextHints(input.manager, input.rawSessionId, input.externalSessionId)
    : { bound: false }
  const explicitBotId = input.explicitBotId?.trim() || undefined

  const isPrivileged = isPrivilegedConsoleCaller(
    input.manager,
    {
      ...(input.requestSessionId ? { sessionId: input.requestSessionId } : {}),
      ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
    },
    input.auth,
  )

  if (input.auth.isCliAuthenticated && !isPrivileged) {
    const callerBotId = hints.bound ? hints.botId?.trim() || undefined : undefined
    if (!callerBotId) {
      const code = identity.provided ? 'unresolved_session_context' : 'memory_session_required'
      return {
        ok: false,
        response: ok(
          {
            ok: false,
            code,
            error: identity.provided
              ? `无法解析当前智能体会话上下文（${identity.rawSessionId}），已拒绝未绑定会话${input.actionLabel}`
              : `智能体会话调用记忆接口必须携带已绑定的会话上下文，已拒绝无会话${input.actionLabel}`,
          },
          403,
        ),
      }
    }
    if (explicitBotId && explicitBotId !== callerBotId) {
      return {
        ok: false,
        response: ok(
          {
            ok: false,
            code: 'memory_cross_bot_forbidden',
            error: `禁止跨智能体${input.actionLabel}（当前会话归属 "${callerBotId}"，拒绝访问 "${explicitBotId}"）`,
          },
          403,
        ),
      }
    }
    return {
      ok: true,
      scope: {
        identity,
        hints,
        enforcedBotId: callerBotId,
        effectiveBotId: callerBotId,
      },
    }
  }

  if (identity.provided && !hints.bound && !explicitBotId) {
    throw new SessionIdentityError(
      'unresolved_session_context',
      `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体${input.actionLabel}；请显式指定 --bot`,
      400,
    )
  }

  return {
    ok: true,
    scope: {
      identity,
      hints,
      effectiveBotId: explicitBotId || hints.botId,
    },
  }
}

function assertMemoryEntryOwnership(
  entry: Pick<LarkMemoryEntry, 'id' | 'botId'>,
  enforcedBotId: string | undefined,
  actionLabel: string,
): LarkApiResponse | undefined {
  if (enforcedBotId && entry.botId !== enforcedBotId) {
    return ok(
      {
        ok: false,
        code: 'memory_cross_bot_forbidden',
        error: `记忆条目 "${entry.id}" 属于其他智能体，禁止跨智能体${actionLabel}`,
      },
      403,
    )
  }
  return undefined
}

function assertMemoryEntryTrustedAccess(
  manager: LarkBridgeManager,
  entry: Pick<LarkMemoryEntry, 'id' | 'botId' | 'scope' | 'scopeId'>,
  enforcedBotId: string | undefined,
  actionLabel: string,
): LarkApiResponse | undefined {
  if (!enforcedBotId) return undefined
  if (canAccessPeerMemoryEntry(manager.store, enforcedBotId, entry)) {
    return undefined
  }
  return ok(
    {
      ok: false,
      code: 'memory_cross_bot_forbidden',
      error: `记忆条目 "${entry.id}" 属于其他智能体，禁止跨智能体${actionLabel}`,
    },
    403,
  )
}

function memoryErrorResponse(err: unknown): LarkApiResponse {
  if (err instanceof MemoryStateError) {
    return ok({ ok: false, code: err.code, error: err.message }, err.status)
  }
  if (err instanceof SessionIdentityError) {
    return ok({ ok: false, code: err.code, error: err.message }, err.status)
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('禁止跨智能体')) {
    return ok({ ok: false, code: 'memory_cross_bot_forbidden', error: msg }, 403)
  }
  return ok({ ok: false, error: msg }, 400)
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
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request),
        externalSessionId: request.externalSessionId,
        explicitBotId: url.searchParams.get('botId') ?? undefined,
        actionLabel: '读取记忆',
      })
      if (!caller.ok) return caller.response
      const { identity, hints, effectiveBotId: botId } = caller.scope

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
      const botNamesById = buildBotNameMap(manager)
      const wireEntries = page.entries.map((entry) => toMemoryWireDto(entry, botNamesById, botId))
      const includeSemanticEdges = url.searchParams.get('includeSemanticEdges') === '1'
      const semanticEdges = includeSemanticEdges
        ? memory.computeSemanticEdges(page.entries)
        : undefined
      return ok({
        ok: true,
        ...(botId ? { botId, markdownPath: memory.memoryMarkdownPath(botId) } : {}),
        entries: wireEntries,
        ...(semanticEdges !== undefined ? { semanticEdges } : {}),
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
    handler: ({ manager, url, request, auth }) => {
      const memory = manager.memory
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request),
        externalSessionId: request.externalSessionId,
        explicitBotId: url.searchParams.get('botId') ?? undefined,
        actionLabel: '读取记忆统计',
      })
      if (!caller.ok) return caller.response
      const botId = caller.scope.effectiveBotId
      const facets = memory.getFacets(botId)
      return ok({
        ok: true,
        ...(botId ? { botId, markdownPath: memory.memoryMarkdownPath(botId) } : {}),
        facets,
      })
    },
  },
  {
    method: 'GET',
    pattern: '/memory/batch',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request),
        externalSessionId: request.externalSessionId,
        explicitBotId: url.searchParams.get('botId') ?? undefined,
        actionLabel: '读取记忆',
      })
      if (!caller.ok) return caller.response
      const { identity, hints, enforcedBotId } = caller.scope

      const rawIds = url.searchParams.get('ids')?.trim() ?? ''
      const ids = Array.from(
        new Set(
          rawIds
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      )
      if (ids.length === 0) {
        return ok({ ok: false, error: 'ids is required' }, 400)
      }
      if (ids.length > 100) {
        return ok({ ok: false, error: 'too many ids (max 100)' }, 400)
      }

      // Check authorization on every matched entry before recording recalls.
      const peek = manager.memory.getMany(ids, { recordRecall: false })
      for (const entry of peek.entries) {
        const denied = assertMemoryEntryTrustedAccess(manager, entry, enforcedBotId, '读取记忆')
        if (denied) return denied
      }

      const recordRecall = shouldRecordMemoryRecall({
        isCliAuthenticated: auth.isCliAuthenticated,
        url,
        manager,
        identity,
        hints,
      })
      const fetched =
        recordRecall && peek.entries.length > 0
          ? manager.memory.getMany(ids, { recordRecall: true })
          : peek
      const viewerBotId = caller.scope.effectiveBotId
      const botNamesById = buildBotNameMap(manager)
      return ok({
        ok: true,
        entries: fetched.entries.map((entry) => toMemoryWireDto(entry, botNamesById, viewerBotId)),
        missingIds: fetched.missingIds,
      })
    },
  },
  {
    method: 'POST',
    pattern: '/memory/supersede',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const memory = manager.memory
      const body = bodyRecord(request.body)
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request, body),
        externalSessionId: request.externalSessionId,
        explicitBotId: typeof body.botId === 'string' ? body.botId : undefined,
        actionLabel: '纠偏记忆',
      })
      if (!caller.ok) return caller.response

      const rawOldIds = body.oldIds ?? body.ids
      const oldIds: string[] = Array.isArray(rawOldIds)
        ? rawOldIds
            .filter((v): v is string => typeof v === 'string')
            .map((s) => s.trim())
            .filter(Boolean)
        : typeof rawOldIds === 'string'
          ? rawOldIds
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : []
      if (oldIds.length === 0) {
        return ok({ ok: false, error: 'oldIds is required' }, 400)
      }
      if (oldIds.length > 50) {
        return ok({ ok: false, error: 'too many oldIds (max 50)' }, 400)
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
      if (!reason) {
        return ok({ ok: false, error: 'reason is required' }, 400)
      }

      const intoId =
        typeof body.intoId === 'string' && body.intoId.trim() ? body.intoId.trim() : undefined
      const titleProvided = typeof body.title === 'string' && body.title.trim().length > 0
      const contentProvided = typeof body.content === 'string' && body.content.trim().length > 0
      const rawTitleSupplied = body.title !== undefined
      const rawContentSupplied = body.content !== undefined
      if (intoId && (rawTitleSupplied || rawContentSupplied)) {
        return ok(
          {
            ok: false,
            code: 'conflicting_supersede_target',
            error: '不能同时指定 intoId 与替代记忆正文（title/content）',
          },
          400,
        )
      }
      if (
        titleProvided !== contentProvided ||
        (rawTitleSupplied && !titleProvided) ||
        (rawContentSupplied && !contentProvided)
      ) {
        return ok(
          {
            ok: false,
            code: 'incomplete_replacement',
            error: '提供替代记忆时必须同时传入非空的 title 与 content（禁止仅传其一）',
          },
          400,
        )
      }
      const hasReplacement = titleProvided && contentProvided
      const enforcedBotId = caller.scope.enforcedBotId
      const firstExisting = memory.get(oldIds[0]!, { recordRecall: false })
      const sessionId = caller.scope.identity.canonicalSessionId
      const tags = parseTagsInput(body.tags)
      const scope = parseOptionalEnum(body.scope, (v) => LarkMemoryScopeSchema.parse(v))
      const confidence = parseOptionalEnum(body.confidence, (v) =>
        LarkMemoryConfidenceSchema.parse(v),
      )

      try {
        const outcome = memory.supersedeMany(oldIds, {
          reason,
          ...(intoId ? { intoId } : {}),
          ...(enforcedBotId ? { callerBotId: enforcedBotId } : {}),
          ...(hasReplacement
            ? {
                replacement: {
                  type:
                    parseOptionalEnum(body.type, (v) => LarkMemoryTypeSchema.parse(v)) ??
                    firstExisting?.type ??
                    'project',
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
        const botNamesById = buildBotNameMap(manager)
        const viewerBotId = caller.scope.effectiveBotId
        return ok({
          ok: true,
          oldEntries: outcome.oldEntries.map((entry) =>
            toMemoryWireDto(entry, botNamesById, viewerBotId),
          ),
          ...(outcome.replacementEntry
            ? { replacementEntry: toMemoryWireDto(outcome.replacementEntry, botNamesById, viewerBotId) }
            : {}),
          targetMode: outcome.targetMode,
        })
      } catch (err) {
        return memoryErrorResponse(err)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/memory/verify',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const memory = manager.memory
      const body = bodyRecord(request.body)
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request, body),
        externalSessionId: request.externalSessionId,
        explicitBotId: typeof body.botId === 'string' ? body.botId : undefined,
        actionLabel: '核验记忆',
      })
      if (!caller.ok) return caller.response
      const botId = caller.scope.effectiveBotId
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
        const result = memory.verify(ids, {
          ...(botId ? { botId } : {}),
          ...(caller.scope.enforcedBotId ? { callerBotId: caller.scope.enforcedBotId } : {}),
        })
        return ok({
          ok: true,
          ...result,
          ...(botId ? { botId, markdownPath: memory.memoryMarkdownPath(botId) } : {}),
        })
      } catch (err) {
        return memoryErrorResponse(err)
      }
    },
  },
  {
    method: 'GET',
    pattern: '/memory/:id',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth, params }) => {
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request),
        externalSessionId: request.externalSessionId,
        explicitBotId: url.searchParams.get('botId') ?? undefined,
        actionLabel: '读取记忆',
      })
      if (!caller.ok) return caller.response
      const { identity, hints, enforcedBotId } = caller.scope

      // Inspect entry authorization before recording recall so unauthorized cross-bot lookups
      // can neither read content nor mutate target recall telemetry.
      const peek = manager.memory.get(params.id!, { recordRecall: false })
      if (!peek) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      const denied = assertMemoryEntryTrustedAccess(manager, peek, enforcedBotId, '读取记忆')
      if (denied) return denied

      const recordRecall = shouldRecordMemoryRecall({
        isCliAuthenticated: auth.isCliAuthenticated,
        url,
        manager,
        identity,
        hints,
      })
      const entry = recordRecall
        ? (manager.memory.get(params.id!, { recordRecall: true }) ?? peek)
        : peek
      const viewerBotId = caller.scope.effectiveBotId
      const botNamesById = buildBotNameMap(manager)
      const wireEntry = toMemoryWireDto(entry, botNamesById, viewerBotId)
      const includeLineage = url.searchParams.get('includeLineage') === '1'
      if (!includeLineage) {
        return ok({ ok: true, entry: wireEntry })
      }
      const predecessors = manager.memory
        .listPredecessors(entry.id)
        .filter((pred) => !enforcedBotId || canAccessPeerMemoryEntry(manager.store, enforcedBotId, pred))
        .map((pred) => toMemoryWireDto(pred, botNamesById, viewerBotId))
      const rawReplacement = entry.supersededBy
        ? manager.memory.get(entry.supersededBy, { recordRecall: false })
        : undefined
      const replacementEntry =
        rawReplacement &&
        (!enforcedBotId || canAccessPeerMemoryEntry(manager.store, enforcedBotId, rawReplacement))
          ? toMemoryWireDto(rawReplacement, botNamesById, viewerBotId)
          : undefined
      return ok({
        ok: true,
        entry: wireEntry,
        predecessors,
        ...(replacementEntry ? { replacementEntry } : {}),
      })
    },
  },
  {
    method: 'POST',
    pattern: '/memory',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const memory = manager.memory
      const body = bodyRecord(request.body)
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request, body),
        externalSessionId: request.externalSessionId,
        explicitBotId: typeof body.botId === 'string' ? body.botId : undefined,
        actionLabel: '写入记忆',
      })
      if (!caller.ok) return caller.response
      const { identity, hints, effectiveBotId } = caller.scope
      const sessionId = identity.canonicalSessionId
      const botId = effectiveBotId || ''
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

      try {
        const outcome = memory.upsert({
          ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
          botId,
          ...(caller.scope.enforcedBotId ? { callerBotId: caller.scope.enforcedBotId } : {}),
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
        const botNamesById = buildBotNameMap(manager)
        return ok(
          {
            ok: true,
            action: outcome.action,
            entry: toMemoryWireDto(outcome.entry, botNamesById, botId),
            ...(outcome.supersededEntry
              ? { supersededEntry: toMemoryWireDto(outcome.supersededEntry, botNamesById, botId) }
              : {}),
            markdownPath: memory.memoryMarkdownPath(botId),
          },
          outcome.action === 'created' ? 201 : 200,
        )
      } catch (err) {
        return memoryErrorResponse(err)
      }
    },
  },
  {
    method: 'PUT',
    pattern: '/memory/:id',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth, params }) => {
      const body = bodyRecord(request.body)
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request, body),
        externalSessionId: request.externalSessionId,
        explicitBotId: typeof body.botId === 'string' ? body.botId : undefined,
        actionLabel: '修改记忆',
      })
      if (!caller.ok) return caller.response

      const existing = manager.memory.get(params.id!, { recordRecall: false })
      if (!existing) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      const enforcedBotId = caller.scope.enforcedBotId
      const denied = assertMemoryEntryTrustedAccess(manager, existing, enforcedBotId, '修改记忆')
      if (denied) return denied

      const scope = parseOptionalEnum(body.scope, (v) => LarkMemoryScopeSchema.parse(v))
      const type = parseOptionalEnum(body.type, (v) => LarkMemoryTypeSchema.parse(v))
      const confidence = parseOptionalEnum(body.confidence, (v) =>
        LarkMemoryConfidenceSchema.parse(v),
      )
      const status = parseOptionalEnum(body.status, (v) => LarkMemoryStatusSchema.parse(v))
      const tags = parseTagsInput(body.tags)

      if (enforcedBotId && existing.botId !== enforcedBotId) {
        if (status === 'archived') {
          return ok(
            {
              ok: false,
              code: 'memory_cross_bot_forbidden',
              error: `记忆条目 "${existing.id}" 属于其他智能体，非归属方禁止归档`,
            },
            403,
          )
        }
        if (scope !== undefined || typeof body.scopeId === 'string') {
          const targetScope = scope ?? existing.scope
          const targetScopeId = normalizeMemoryScopeId(
            targetScope,
            typeof body.scopeId === 'string' ? body.scopeId : existing.scopeId,
          )
          if (
            targetScope === 'bot' ||
            !canAccessPeerMemoryEntry(manager.store, enforcedBotId, {
              botId: existing.botId,
              scope: targetScope,
              scopeId: targetScopeId,
            })
          ) {
            return ok(
              {
                ok: false,
                code: 'memory_cross_bot_forbidden',
                error: `禁止将其他智能体的共享记忆变更至非互信作用域（${targetScope}:${targetScopeId}）`,
              },
              403,
            )
          }
        }
      }

      try {
        const updated = manager.memory.update(
          params.id!,
          {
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
          },
          undefined,
          { ...(enforcedBotId ? { callerBotId: enforcedBotId } : {}) },
        )
        if (!updated) {
          return ok({ ok: false, error: 'memory_not_found' }, 404)
        }
        const botNamesById = buildBotNameMap(manager)
        return ok({
          ok: true,
          entry: toMemoryWireDto(updated, botNamesById, caller.scope.effectiveBotId),
        })
      } catch (err) {
        return memoryErrorResponse(err)
      }
    },
  },
  {
    method: 'POST',
    pattern: '/memory/:id/supersede',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth, params }) => {
      const memory = manager.memory
      const memoryId = params.id!
      const body = bodyRecord(request.body)
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request, body),
        externalSessionId: request.externalSessionId,
        explicitBotId: typeof body.botId === 'string' ? body.botId : undefined,
        actionLabel: '纠偏记忆',
      })
      if (!caller.ok) return caller.response

      const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
      if (!reason) {
        return ok({ ok: false, error: 'reason is required' }, 400)
      }
      const existing = memory.get(memoryId, { recordRecall: false })
      if (!existing) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      const enforcedBotId = caller.scope.enforcedBotId
      const denied = assertMemoryEntryTrustedAccess(manager, existing, enforcedBotId, '纠偏记忆')
      if (denied) return denied

      const intoId =
        typeof body.intoId === 'string' && body.intoId.trim() ? body.intoId.trim() : undefined
      const titleProvided = typeof body.title === 'string' && body.title.trim().length > 0
      const contentProvided = typeof body.content === 'string' && body.content.trim().length > 0
      const rawTitleSupplied = body.title !== undefined
      const rawContentSupplied = body.content !== undefined
      if (intoId && (rawTitleSupplied || rawContentSupplied)) {
        return ok(
          {
            ok: false,
            code: 'conflicting_supersede_target',
            error: '不能同时指定 intoId 与替代记忆正文（title/content）',
          },
          400,
        )
      }
      if (
        titleProvided !== contentProvided ||
        (rawTitleSupplied && !titleProvided) ||
        (rawContentSupplied && !contentProvided)
      ) {
        return ok(
          {
            ok: false,
            code: 'incomplete_replacement',
            error: '提供替代记忆时必须同时传入非空的 title 与 content（禁止仅传其一）',
          },
          400,
        )
      }
      const hasReplacement = titleProvided && contentProvided
      const sessionId = caller.scope.identity.canonicalSessionId
      const tags = parseTagsInput(body.tags)
      const scope = parseOptionalEnum(body.scope, (v) => LarkMemoryScopeSchema.parse(v))
      const confidence = parseOptionalEnum(body.confidence, (v) =>
        LarkMemoryConfidenceSchema.parse(v),
      )

      if (hasReplacement && enforcedBotId && existing.botId !== enforcedBotId) {
        const targetScope = scope ?? existing.scope
        const targetScopeId = normalizeMemoryScopeId(
          targetScope,
          typeof body.scopeId === 'string' ? body.scopeId : existing.scopeId,
        )
        if (
          targetScope === 'bot' ||
          !canAccessPeerMemoryEntry(manager.store, enforcedBotId, {
            botId: existing.botId,
            scope: targetScope,
            scopeId: targetScopeId,
          })
        ) {
          return ok(
            {
              ok: false,
              code: 'memory_cross_bot_forbidden',
              error: `禁止将其他智能体的共享记忆纠偏至非互信作用域（${targetScope}:${targetScopeId}）`,
            },
            403,
          )
        }
      }

      try {
        const outcome = memory.supersede(memoryId, {
          reason,
          ...(intoId ? { intoId } : {}),
          ...(enforcedBotId ? { callerBotId: enforcedBotId } : {}),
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
        const botNamesById = buildBotNameMap(manager)
        const viewerBotId = caller.scope.effectiveBotId
        return ok({
          ok: true,
          oldEntry: toMemoryWireDto(outcome.oldEntry, botNamesById, viewerBotId),
          ...(outcome.replacementEntry
            ? { replacementEntry: toMemoryWireDto(outcome.replacementEntry, botNamesById, viewerBotId) }
            : {}),
        })
      } catch (err) {
        return memoryErrorResponse(err)
      }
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
    handler: ({ manager, url, request, auth, params }) => {
      const memory = manager.memory
      const memoryId = params.id!
      const caller = resolveAndAssertMemoryCallerScope({
        manager,
        auth,
        requestSessionId: request.sessionId,
        rawSessionId: resolveMemoryRawSessionId(manager, auth, url, request),
        externalSessionId: request.externalSessionId,
        explicitBotId: url.searchParams.get('botId') ?? undefined,
        actionLabel: '删除或归档记忆',
      })
      if (!caller.ok) return caller.response

      const existing = memory.get(memoryId, { recordRecall: false })
      if (!existing) {
        return ok({ ok: false, error: 'memory_not_found' }, 404)
      }
      const denied = assertMemoryEntryOwnership(existing, caller.scope.enforcedBotId, '删除或归档记忆')
      if (denied) return denied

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
