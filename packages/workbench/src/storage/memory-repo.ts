import { randomBytes } from 'node:crypto'
import {
  LarkMemoryConfidenceSchema,
  LarkMemoryScopeSchema,
  LarkMemoryStatusSchema,
  LarkMemoryTypeSchema,
  MEMORY_MAX_CONTENT_CHARS,
  MEMORY_MAX_TITLE_CHARS,
  matchesMemoryContext,
  matchesTrustedPeerMemoryEntry,
  normalizeMemoryScopeId,
  normalizeMemoryTags,
  normalizeMemoryTitleKey,
  type LarkMemoryConfidence,
  type LarkMemoryEntry,
  type LarkMemoryScope,
  type LarkMemoryStatus,
  type LarkMemoryType,
  type MemoryRecallContext,
  type TrustedMemoryPeerScope,
} from '@workmate/channel-lark'
import type { BridgeDatabase } from './database.js'
import {
  appendMemoryFilterClauses,
  appendTokenLikeClauses,
  buildCjkSubtermFallbackPlan,
  buildMemoryOrderBySql,
  buildTrustedBotVisibilitySql,
  buildWorkspaceScopePredicateSql,
  escapeLikePattern,
  isActiveOnlyMemoryStatus,
  parseMemorySearchQuery,
  type MemoryFilterOptions,
  type MemorySortBy,
} from './memory-search.js'

interface MemoryRow {
  id: string
  bot_id: string
  scope: string
  scope_id: string
  type: string
  title: string
  title_key: string
  content: string
  tags_json: string
  confidence: string
  pinned: number
  status: string
  source_session_id: string | null
  superseded_by: string | null
  superseded_at_ms: number | null
  supersede_reason: string | null
  created_at_ms: number
  updated_at_ms: number
  last_verified_ms: number
  last_recalled_ms: number | null
  recall_count: number
}

export interface MemoryQueryOptions extends MemoryFilterOptions {
  readonly query?: string
  readonly limit?: number
  readonly offset?: number
  readonly sortBy?: MemorySortBy
}

export interface MemoryPageResult {
  readonly entries: readonly LarkMemoryEntry[]
  readonly total: number
  readonly offset: number
  readonly limit: number
  readonly hasMore: boolean
}

export interface MemoryScopeFacet {
  readonly scopeId: string
  readonly count: number
}

export interface MemoryFacets {
  readonly totalCount: number
  readonly activeCount: number
  readonly pinnedCount: number
  readonly historyCount: number
  readonly historyCounts: {
    readonly superseded: number
    readonly archived: number
  }
  readonly typeCounts: Readonly<Record<LarkMemoryType, number>>
  readonly scopes: {
    readonly globalCount: number
    readonly workspaceTotal: number
    readonly workspaces: readonly MemoryScopeFacet[]
    readonly chatTotal: number
    readonly chats: readonly MemoryScopeFacet[]
  }
  readonly topTags: ReadonlyArray<{ readonly tag: string; readonly count: number }>
}

export class MemoryStateError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 409) {
    super(message)
    this.name = 'MemoryStateError'
    this.code = code
    this.status = status
  }
}

export interface MemoryUpsertInput {
  readonly id?: string
  readonly botId: string
  readonly scope?: LarkMemoryScope
  readonly scopeId?: string
  readonly type: LarkMemoryType
  readonly title: string
  readonly content: string
  readonly tags?: readonly string[]
  readonly confidence?: LarkMemoryConfidence
  readonly pinned?: boolean
  readonly sourceSessionId?: string
  readonly supersedesId?: string
  readonly supersedeReason?: string
  readonly trustedPeerScopes?: readonly TrustedMemoryPeerScope[]
}

export interface MemoryUpdateInput {
  readonly scope?: LarkMemoryScope
  readonly scopeId?: string
  readonly type?: LarkMemoryType
  readonly title?: string
  readonly content?: string
  readonly tags?: readonly string[]
  readonly confidence?: LarkMemoryConfidence
  readonly pinned?: boolean
  readonly status?: LarkMemoryStatus
  readonly verified?: boolean
}

export interface MemoryUpsertOutcome {
  readonly action: 'created' | 'updated'
  readonly entry: LarkMemoryEntry
  readonly supersededEntry?: LarkMemoryEntry
}

export interface MemorySupersedeOutcome {
  readonly oldEntry: LarkMemoryEntry
  readonly replacementEntry?: LarkMemoryEntry
}

export interface MemorySupersedeManyOutcome {
  readonly oldEntries: readonly LarkMemoryEntry[]
  readonly replacementEntry?: LarkMemoryEntry
  readonly targetMode: 'created' | 'existing' | 'none'
}

export interface MemorySupersedeInput {
  readonly reason: string
  readonly intoId?: string
  readonly replacement?: Omit<MemoryUpsertInput, 'botId' | 'supersedesId' | 'supersedeReason'>
  readonly callerBotId?: string
  readonly trustedPeerScopes?: readonly TrustedMemoryPeerScope[]
}

function generateMemoryId(): string {
  return `mem-${randomBytes(5).toString('hex')}`
}

function sanitizeTitle(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) throw new Error('记忆标题不能为空')
  return clean.slice(0, MEMORY_MAX_TITLE_CHARS)
}

function sanitizeContent(raw: string): string {
  const clean = raw.trim()
  if (!clean) throw new Error('记忆内容不能为空')
  if (clean.length > MEMORY_MAX_CONTENT_CHARS) {
    throw new Error(
      `记忆内容过长（当前 ${clean.length} 字，上限 ${MEMORY_MAX_CONTENT_CHARS} 字），请精简后重试`,
    )
  }
  return clean
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

export class MemoryRepo {
  private static readonly FTS_OPTIMIZE_WRITE_INTERVAL = 50
  private ftsWriteCount = 0

  constructor(private readonly db: BridgeDatabase) {}

  get(id: string): LarkMemoryEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(id.trim()) as unknown as MemoryRow | undefined
    return row ? this.hydrate(row) : undefined
  }

  getMany(ids: readonly string[]): {
    readonly entries: readonly LarkMemoryEntry[]
    readonly missingIds: readonly string[]
  } {
    const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)))
    if (uniqueIds.length === 0) {
      return { entries: [], missingIds: [] }
    }
    const placeholders = uniqueIds.map(() => '?').join(', ')
    const rows = this.db
      .prepare(`SELECT * FROM memory_entries WHERE id IN (${placeholders})`)
      .all(...uniqueIds) as unknown as MemoryRow[]
    const byId = new Map<string, LarkMemoryEntry>()
    for (const row of rows) {
      const hydrated = this.hydrate(row)
      byId.set(hydrated.id, hydrated)
    }
    const entries: LarkMemoryEntry[] = []
    const missingIds: string[] = []
    for (const id of uniqueIds) {
      const found = byId.get(id)
      if (found) entries.push(found)
      else missingIds.push(id)
    }
    return { entries, missingIds }
  }

  listPredecessors(entryId: string): LarkMemoryEntry[] {
    const cleanId = entryId.trim()
    if (!cleanId) return []
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE superseded_by = ?
         ORDER BY COALESCE(superseded_at_ms, updated_at_ms) DESC`,
      )
      .all(cleanId) as unknown as MemoryRow[]
    return rows.map((r) => this.hydrate(r))
  }

  countActiveByBot(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT bot_id, COUNT(*) AS cnt FROM memory_entries WHERE status = 'active' GROUP BY bot_id")
      .all() as Array<{ bot_id: string; cnt: number }>
    const map = new Map<string, number>()
    for (const r of rows) {
      map.set(String(r.bot_id), Number(r.cnt ?? 0))
    }
    return map
  }

  countActiveForBot(botId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_entries WHERE bot_id = ? AND status = 'active'")
      .get(botId) as { cnt?: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  /**
   * SQL-pushed context query: fetches only active entries matching the session's
   * `(bot | current chat | current workspace)` scopes (plus mutually trusted peer
   * shared scopes) directly via index so other chats/workspaces never crowd out
   * relevant memories past a global row cap.
   */
  listActiveForContext(context: MemoryRecallContext, maxRows = 2000): LarkMemoryEntry[] {
    const botId = context.botId.trim()
    if (!botId) return []
    const bounded = Math.min(5000, Math.max(1, Math.floor(maxRows)))

    const params: Array<string | number> = []
    const visibilitySql = buildTrustedBotVisibilitySql(botId, context.trustedPeerScopes, params)

    const contextPredicates: string[] = ["(scope = 'bot' AND bot_id = ?)"]
    params.push(botId)

    const chatId = context.chatId?.trim()
    if (chatId) {
      contextPredicates.push("(scope = 'chat' AND scope_id = ?)")
      params.push(chatId)
    }
    if (context.workingDir) {
      const normalizedDir = normalizeMemoryScopeId('workspace', context.workingDir)
      if (normalizedDir) {
        const wsSql = buildWorkspaceScopePredicateSql(normalizedDir, params)
        contextPredicates.push(`(scope = 'workspace' AND ${wsSql})`)
      }
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE status = 'active' AND ${visibilitySql} AND (${contextPredicates.join(' OR ')})
         ORDER BY pinned DESC, last_verified_ms DESC, updated_at_ms DESC
         LIMIT ?`,
      )
      .all(...params, bounded) as unknown as MemoryRow[]
    return rows
      .map((r) => this.hydrate(r))
      .filter((entry) => matchesMemoryContext(entry, context))
  }

  /**
   * Fetches all active memories visible to a single bot (own memories + mutually trusted
   * peer shared chat/workspace memories, bounded by a generous safety ceiling) for
   * Dreaming Stage 2 audits and `MEMORY.md` projection without silent 200/500 truncation.
   */
  listAllActiveForBot(
    botId: string,
    maxRows = 5000,
    trustedPeerScopes?: readonly TrustedMemoryPeerScope[],
  ): LarkMemoryEntry[] {
    const cleanBotId = botId.trim()
    if (!cleanBotId) return []
    const bounded = Math.min(10_000, Math.max(1, Math.floor(maxRows)))
    const params: Array<string | number> = []
    const visibilitySql = buildTrustedBotVisibilitySql(cleanBotId, trustedPeerScopes, params)
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE ${visibilitySql} AND status = 'active'
         ORDER BY pinned DESC, last_verified_ms DESC, updated_at_ms DESC
         LIMIT ?`,
      )
      .all(...params, bounded) as unknown as MemoryRow[]
    return rows.map((r) => this.hydrate(r))
  }

  listPage(options: MemoryQueryOptions = {}): MemoryPageResult {
    const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const query = options.query?.trim() ?? ''
    if (query) {
      return this.searchPage(query, { ...options, limit, offset })
    }

    const where: string[] = []
    const params: Array<string | number> = []
    appendMemoryFilterClauses(where, params, options)

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const orderSql = buildMemoryOrderBySql(options.sortBy)
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memory_entries ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined
    const total = Number(countRow?.cnt ?? 0)
    const rows =
      offset < total
        ? (this.db
            .prepare(
              `SELECT * FROM memory_entries
               ${whereSql}
               ORDER BY ${orderSql}
               LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as unknown as MemoryRow[])
        : []
    const entries = rows.map((r) => this.hydrate(r))
    return {
      entries,
      total,
      offset,
      limit,
      hasMore: offset + entries.length < total,
    }
  }

  list(options: MemoryQueryOptions = {}): LarkMemoryEntry[] {
    return [...this.listPage(options).entries]
  }

  searchPage(rawQuery: string, options: MemoryQueryOptions = {}): MemoryPageResult {
    const query = rawQuery.trim()
    const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 20)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    if (!query) return this.listPage({ ...options, limit, offset })

    const parsed = parseMemorySearchQuery(query)
    if (parsed.allTokens.length === 0) {
      return this.listPage({ ...options, limit, offset })
    }

    // Active-only queries leverage the purified FTS5 trigram index for >=3-char tokens while
    // preserving every <3-char token (e.g. Chinese bigrams like "限流") via SQL LIKE clauses.
    if (parsed.ftsMatchQuery && isActiveOnlyMemoryStatus(options.status)) {
      try {
        const where: string[] = ['memory_entries_fts MATCH ?']
        const params: Array<string | number> = [parsed.ftsMatchQuery]
        appendMemoryFilterClauses(where, params, options, 'm.')
        appendTokenLikeClauses(where, params, parsed.shortTokens, { prefix: 'm.' })

        const whereSql = where.join(' AND ')
        const countRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM memory_entries m
             JOIN memory_entries_fts f ON f.entry_id = m.id
             WHERE ${whereSql}`,
          )
          .get(...params) as { cnt?: number } | undefined
        const total = Number(countRow?.cnt ?? 0)
        if (total > 0) {
          const orderSql = buildMemoryOrderBySql(options.sortBy, { prefix: 'm.', ftsRank: true })
          const rows =
            offset < total
              ? (this.db
                  .prepare(
                    `SELECT m.* FROM memory_entries m
                     JOIN memory_entries_fts f ON f.entry_id = m.id
                     WHERE ${whereSql}
                     ORDER BY ${orderSql}
                     LIMIT ? OFFSET ?`,
                  )
                  .all(...params, limit, offset) as unknown as MemoryRow[])
              : []
          const entries = rows.map((r) => this.hydrate(r))
          return {
            entries,
            total,
            offset,
            limit,
            hasMore: offset + entries.length < total,
          }
        }
      } catch {
        // Gracefully fall back to LIKE matching if FTS syntax cannot parse unusual input.
      }
    }

    const where: string[] = []
    const params: Array<string | number> = []
    appendMemoryFilterClauses(where, params, options)
    appendTokenLikeClauses(where, params, parsed.allTokens, { includeMetadataFields: true })

    const whereSql = where.join(' AND ')
    const orderSql = buildMemoryOrderBySql(options.sortBy)
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memory_entries WHERE ${whereSql}`)
      .get(...params) as { cnt?: number } | undefined
    const total = Number(countRow?.cnt ?? 0)
    if (total === 0) {
      const fallback = buildCjkSubtermFallbackPlan(query)
      if (fallback) {
        return this.searchPageBySubterms(fallback, options, limit, offset)
      }
    }
    const rows =
      offset < total
        ? (this.db
            .prepare(
              `SELECT * FROM memory_entries
               WHERE ${whereSql}
               ORDER BY ${orderSql}
               LIMIT ? OFFSET ?`,
            )
            .all(...params, limit, offset) as unknown as MemoryRow[])
        : []
    const entries = rows.map((r) => this.hydrate(r))
    return {
      entries,
      total,
      offset,
      limit,
      hasMore: offset + entries.length < total,
    }
  }

  private searchPageBySubterms(
    plan: { readonly terms: readonly string[]; readonly minMatch: number },
    options: MemoryQueryOptions,
    limit: number,
    offset: number,
  ): MemoryPageResult {
    const filterWhere: string[] = []
    const filterParams: Array<string | number> = []
    appendMemoryFilterClauses(filterWhere, filterParams, options)

    const scoreParts: string[] = []
    const scoreParams: Array<string | number> = []
    for (const term of plan.terms) {
      const pattern = `%${escapeLikePattern(term.toLowerCase())}%`
      scoreParts.push(
        `(CASE WHEN LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(tags_json) LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`,
      )
      scoreParams.push(pattern, pattern, pattern)
    }

    const scoreExpr = scoreParts.join(' + ')
    const whereClause = filterWhere.length > 0 ? `${filterWhere.join(' AND ')} AND ` : ''
    const baseParams = [...filterParams, ...scoreParams, plan.minMatch]

    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memory_entries
         WHERE ${whereClause}(${scoreExpr}) >= ?`,
      )
      .get(...baseParams) as { cnt?: number } | undefined
    const total = Number(countRow?.cnt ?? 0)
    if (total === 0) {
      return { entries: [], total: 0, offset, limit, hasMore: false }
    }

    const secondaryOrderSql = buildMemoryOrderBySql(options.sortBy)
    const rows =
      offset < total
        ? (this.db
            .prepare(
              `SELECT *, (${scoreExpr}) AS _match_score
               FROM memory_entries
               WHERE ${whereClause}(${scoreExpr}) >= ?
               ORDER BY _match_score DESC, ${secondaryOrderSql}
               LIMIT ? OFFSET ?`,
            )
            .all(...scoreParams, ...baseParams, limit, offset) as unknown as MemoryRow[])
        : []
    const entries = rows.map((r) => this.hydrate(r))
    return {
      entries,
      total,
      offset,
      limit,
      hasMore: offset + entries.length < total,
    }
  }

  search(rawQuery: string, options: MemoryQueryOptions = {}): LarkMemoryEntry[] {
    return [...this.searchPage(rawQuery, options).entries]
  }

  /**
   * Computes exact sidebar/filter counts via SQLite GROUP BY pushdown so counts stay
   * accurate past 500+ memories without hydrating full content bodies into JS.
   */
  getFacets(
    botId?: string,
    topTagLimit = 12,
    trustedPeerScopes?: readonly TrustedMemoryPeerScope[],
  ): MemoryFacets {
    const cleanBotId = botId?.trim() || undefined
    const botParams: Array<string | number> = []
    const botPredicate = cleanBotId
      ? buildTrustedBotVisibilitySql(cleanBotId, trustedPeerScopes, botParams)
      : undefined
    const botWhere = botPredicate ? `WHERE ${botPredicate}` : ''

    const overview = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_cnt,
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_cnt,
           SUM(CASE WHEN status = 'active' AND pinned = 1 THEN 1 ELSE 0 END) AS pinned_cnt,
           SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS superseded_cnt,
           SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived_cnt,
           SUM(CASE WHEN status = 'active' AND type = 'feedback' THEN 1 ELSE 0 END) AS feedback_cnt,
           SUM(CASE WHEN status = 'active' AND type = 'user' THEN 1 ELSE 0 END) AS user_cnt,
           SUM(CASE WHEN status = 'active' AND type = 'project' THEN 1 ELSE 0 END) AS project_cnt,
           SUM(CASE WHEN status = 'active' AND type = 'reference' THEN 1 ELSE 0 END) AS reference_cnt,
           SUM(CASE WHEN status = 'active' AND scope = 'bot' THEN 1 ELSE 0 END) AS global_cnt
         FROM memory_entries
         ${botWhere}`,
      )
      .get(...botParams) as
      | Record<string, number | null | undefined>
      | undefined

    const activeWhere = botPredicate
      ? `WHERE ${botPredicate} AND status = 'active'`
      : "WHERE status = 'active'"
    const scopeRows = this.db
      .prepare(
        `SELECT scope, scope_id, COUNT(*) AS cnt
         FROM memory_entries
         ${activeWhere} AND scope IN ('workspace', 'chat')
         GROUP BY scope, scope_id
         ORDER BY cnt DESC, scope_id ASC`,
      )
      .all(...botParams) as Array<{ scope: string; scope_id: string; cnt: number }>

    const workspaces: MemoryScopeFacet[] = []
    const chats: MemoryScopeFacet[] = []
    let workspaceTotal = 0
    let chatTotal = 0
    for (const r of scopeRows) {
      const cnt = Number(r.cnt ?? 0)
      if (r.scope === 'workspace') {
        workspaceTotal += cnt
        workspaces.push({ scopeId: String(r.scope_id), count: cnt })
      } else if (r.scope === 'chat') {
        chatTotal += cnt
        chats.push({ scopeId: String(r.scope_id), count: cnt })
      }
    }

    const boundedTagLimit = Math.min(50, Math.max(1, Math.floor(topTagLimit)))
    const tagParams: Array<string | number> = []
    const tagBotPredicate = cleanBotId
      ? buildTrustedBotVisibilitySql(cleanBotId, trustedPeerScopes, tagParams, 'm.')
      : undefined
    const tagRows = this.db
      .prepare(
        `SELECT LOWER(TRIM(je.value)) AS tag_key, MIN(TRIM(je.value)) AS tag_label, COUNT(*) AS cnt
         FROM memory_entries m, json_each(m.tags_json) je
         ${tagBotPredicate ? `WHERE ${tagBotPredicate} AND m.status = 'active'` : "WHERE m.status = 'active'"}
           AND TRIM(je.value) != ''
         GROUP BY tag_key
         ORDER BY cnt DESC, tag_label ASC
         LIMIT ?`,
      )
      .all(...tagParams, boundedTagLimit) as Array<{ tag_label: string; cnt: number }>

    const superseded = Number(overview?.superseded_cnt ?? 0)
    const archived = Number(overview?.archived_cnt ?? 0)

    return {
      totalCount: Number(overview?.total_cnt ?? 0),
      activeCount: Number(overview?.active_cnt ?? 0),
      pinnedCount: Number(overview?.pinned_cnt ?? 0),
      historyCount: superseded + archived,
      historyCounts: { superseded, archived },
      typeCounts: {
        feedback: Number(overview?.feedback_cnt ?? 0),
        user: Number(overview?.user_cnt ?? 0),
        project: Number(overview?.project_cnt ?? 0),
        reference: Number(overview?.reference_cnt ?? 0),
      },
      scopes: {
        globalCount: Number(overview?.global_cnt ?? 0),
        workspaceTotal,
        workspaces,
        chatTotal,
        chats,
      },
      topTags: tagRows.map((r) => ({ tag: String(r.tag_label), count: Number(r.cnt ?? 0) })),
    }
  }

  upsert(input: MemoryUpsertInput, nowMs = Date.now()): MemoryUpsertOutcome {
    const botId = input.botId.trim()
    if (!botId) throw new Error('botId 不能为空')
    const scope = LarkMemoryScopeSchema.parse(input.scope ?? 'bot')
    const scopeId = normalizeMemoryScopeId(scope, input.scopeId)
    if (scope !== 'bot' && !scopeId) {
      throw new Error(`scope="${scope}" 必须提供有效的 scopeId`)
    }
    const type = LarkMemoryTypeSchema.parse(input.type)
    const title = sanitizeTitle(input.title)
    const titleKey = normalizeMemoryTitleKey(title)
    const content = sanitizeContent(input.content)
    const tags = normalizeMemoryTags(input.tags)
    const confidence = LarkMemoryConfidenceSchema.parse(input.confidence ?? 'high')

    return this.db.transaction(() => {
      const explicitExisting = input.id ? this.get(input.id) : undefined
      if (
        explicitExisting &&
        explicitExisting.botId !== botId &&
        (!matchesTrustedPeerMemoryEntry(explicitExisting, input.trustedPeerScopes) ||
          !matchesTrustedPeerMemoryEntry(
            { botId: explicitExisting.botId, scope, scopeId },
            input.trustedPeerScopes,
          ))
      ) {
        throw new MemoryStateError(
          'memory_cross_bot_forbidden',
          `记忆条目 "${explicitExisting.id}" 属于其他智能体，禁止跨智能体修改或迁移至非互信作用域`,
          403,
        )
      }
      let sameTitleRow =
        !explicitExisting && !input.supersedesId
          ? (this.db
              .prepare(
                `SELECT * FROM memory_entries
                 WHERE bot_id = ? AND scope = ? AND scope_id = ? AND title_key = ? AND status = 'active'
                 LIMIT 1`,
              )
              .get(botId, scope, scopeId, titleKey) as unknown as MemoryRow | undefined)
          : undefined
      if (
        !explicitExisting &&
        !sameTitleRow &&
        !input.supersedesId &&
        scope !== 'bot' &&
        input.trustedPeerScopes &&
        input.trustedPeerScopes.length > 0
      ) {
        const peerParams: Array<string | number> = []
        const visibilitySql = buildTrustedBotVisibilitySql(botId, input.trustedPeerScopes, peerParams)
        sameTitleRow = this.db
          .prepare(
            `SELECT * FROM memory_entries
             WHERE ${visibilitySql} AND scope = ? AND scope_id = ? AND title_key = ? AND status = 'active'
             ORDER BY pinned DESC, last_verified_ms DESC, updated_at_ms DESC
             LIMIT 1`,
          )
          .get(...peerParams, scope, scopeId, titleKey) as unknown as MemoryRow | undefined
      }
      const existing = explicitExisting ?? (sameTitleRow ? this.hydrate(sameTitleRow) : undefined)

      if (existing) {
        const restoringToActive = existing.status !== 'active'
        const conflict = this.findActiveTitleConflict(
          existing.botId,
          scope,
          scopeId,
          titleKey,
          existing.id,
        )
        if (conflict) {
          throw new MemoryStateError(
            'memory_active_title_conflict',
            `同一作用域下已存在同标题有效记忆（${conflict}），请先归档/纠偏原条目或修改标题`,
            409,
          )
        }
        const pinned = input.pinned !== undefined ? input.pinned : existing.pinned
        const mergedTags = input.tags !== undefined ? tags : existing.tags
        const sourceSessionId = input.sourceSessionId?.trim() || existing.sourceSessionId
        this.db
          .prepare(
            restoringToActive
              ? `UPDATE memory_entries
                 SET scope = ?, scope_id = ?, type = ?, title = ?, title_key = ?, content = ?,
                     tags_json = ?, confidence = ?, pinned = ?, status = 'active',
                     superseded_by = NULL, superseded_at_ms = NULL, supersede_reason = NULL,
                     source_session_id = ?, updated_at_ms = ?, last_verified_ms = ?
                 WHERE id = ?`
              : `UPDATE memory_entries
                 SET scope = ?, scope_id = ?, type = ?, title = ?, title_key = ?, content = ?,
                     tags_json = ?, confidence = ?, pinned = ?, status = 'active',
                     source_session_id = ?, updated_at_ms = ?, last_verified_ms = ?
                 WHERE id = ?`,
          )
          .run(
            scope,
            scopeId,
            type,
            title,
            titleKey,
            content,
            JSON.stringify(mergedTags),
            confidence,
            pinned ? 1 : 0,
            sourceSessionId ?? null,
            nowMs,
            nowMs,
            existing.id,
          )
        const updated = this.get(existing.id)!
        this.syncFts(updated)
        const supersededEntry = this.applySupersedeTarget(
          botId,
          updated.id,
          updated.scope,
          updated.scopeId,
          input.supersedesId,
          input.supersedeReason,
          nowMs,
          input.trustedPeerScopes,
        )
        return {
          action: 'updated',
          entry: updated,
          ...(supersededEntry ? { supersededEntry } : {}),
        }
      }

      const id = input.id?.trim() || generateMemoryId()
      const pinned = Boolean(input.pinned)
      const sourceSessionId = input.sourceSessionId?.trim() || undefined
      this.db
        .prepare(
          `INSERT INTO memory_entries (
             id, bot_id, scope, scope_id, type, title, title_key, content, tags_json,
             confidence, pinned, status, source_session_id, created_at_ms, updated_at_ms,
             last_verified_ms, recall_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 0)`,
        )
        .run(
          id,
          botId,
          scope,
          scopeId,
          type,
          title,
          titleKey,
          content,
          JSON.stringify(tags),
          confidence,
          pinned ? 1 : 0,
          sourceSessionId ?? null,
          nowMs,
          nowMs,
          nowMs,
        )
      const created = this.get(id)!
      this.syncFts(created)

      const supersededEntry = this.applySupersedeTarget(
        botId,
        created.id,
        created.scope,
        created.scopeId,
        input.supersedesId,
        input.supersedeReason,
        nowMs,
        input.trustedPeerScopes,
      )

      return {
        action: 'created',
        entry: created,
        ...(supersededEntry ? { supersededEntry } : {}),
      }
    })
  }

  update(id: string, patch: MemoryUpdateInput, nowMs = Date.now()): LarkMemoryEntry | undefined {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) return undefined

      const nextScope = patch.scope ? LarkMemoryScopeSchema.parse(patch.scope) : existing.scope
      const nextScopeId =
        patch.scope !== undefined || patch.scopeId !== undefined
          ? normalizeMemoryScopeId(nextScope, patch.scopeId ?? existing.scopeId)
          : existing.scopeId
      if (nextScope !== 'bot' && !nextScopeId) {
        throw new Error(`scope="${nextScope}" 必须提供有效的 scopeId`)
      }
      const nextType = patch.type ? LarkMemoryTypeSchema.parse(patch.type) : existing.type
      const nextTitle = patch.title !== undefined ? sanitizeTitle(patch.title) : existing.title
      const nextTitleKey = normalizeMemoryTitleKey(nextTitle)
      const nextContent =
        patch.content !== undefined ? sanitizeContent(patch.content) : existing.content
      const nextTags = patch.tags !== undefined ? normalizeMemoryTags(patch.tags) : existing.tags
      const nextConfidence = patch.confidence
        ? LarkMemoryConfidenceSchema.parse(patch.confidence)
        : existing.confidence
      const nextPinned = patch.pinned !== undefined ? patch.pinned : existing.pinned
      const nextStatus = patch.status ? LarkMemoryStatusSchema.parse(patch.status) : existing.status
      const restoringToActive = existing.status !== 'active' && nextStatus === 'active'
      if (nextStatus === 'active') {
        const conflict = this.findActiveTitleConflict(
          existing.botId,
          nextScope,
          nextScopeId,
          nextTitleKey,
          existing.id,
        )
        if (conflict) {
          throw new MemoryStateError(
            'memory_active_title_conflict',
            `同一作用域下已存在同标题有效记忆（${conflict}），请先归档/纠偏原条目或修改标题后再激活`,
            409,
          )
        }
      }
      const nextVerifiedMs =
        patch.verified === false ? existing.lastVerifiedAtMs : nowMs

      this.db
        .prepare(
          restoringToActive
            ? `UPDATE memory_entries
               SET scope = ?, scope_id = ?, type = ?, title = ?, title_key = ?, content = ?,
                   tags_json = ?, confidence = ?, pinned = ?, status = ?,
                   superseded_by = NULL, superseded_at_ms = NULL, supersede_reason = NULL,
                   updated_at_ms = ?, last_verified_ms = ?
               WHERE id = ?`
            : `UPDATE memory_entries
               SET scope = ?, scope_id = ?, type = ?, title = ?, title_key = ?, content = ?,
                   tags_json = ?, confidence = ?, pinned = ?, status = ?,
                   updated_at_ms = ?, last_verified_ms = ?
               WHERE id = ?`,
        )
        .run(
          nextScope,
          nextScopeId,
          nextType,
          nextTitle,
          nextTitleKey,
          nextContent,
          JSON.stringify(nextTags),
          nextConfidence,
          nextPinned ? 1 : 0,
          nextStatus,
          nowMs,
          nextVerifiedMs,
          existing.id,
        )
      const updated = this.get(existing.id)!
      const tagsChanged =
        existing.tags.length !== nextTags.length ||
        existing.tags.some((t, idx) => t !== nextTags[idx])
      const ftsFieldsChanged =
        existing.title !== nextTitle ||
        existing.content !== nextContent ||
        existing.status !== nextStatus ||
        tagsChanged
      if (ftsFieldsChanged) {
        this.syncFts(updated)
      }
      return updated
    })
  }

  supersede(
    oldId: string,
    input: MemorySupersedeInput,
    nowMs = Date.now(),
  ): MemorySupersedeOutcome | undefined {
    const cleanOldId = oldId.trim()
    if (!cleanOldId) return undefined
    // Preserve backward-compatible `undefined` return when single target does not exist.
    if (!this.get(cleanOldId)) {
      const reason = input.reason.trim()
      if (!reason) throw new Error('纠偏或替代原因 reason 不能为空')
      return undefined
    }
    const outcome = this.supersedeMany([cleanOldId], input, nowMs)
    return {
      oldEntry: outcome.oldEntries[0]!,
      ...(outcome.replacementEntry ? { replacementEntry: outcome.replacementEntry } : {}),
    }
  }

  supersedeMany(
    oldIds: readonly string[],
    input: MemorySupersedeInput,
    nowMs = Date.now(),
  ): MemorySupersedeManyOutcome {
    const uniqueOldIds = Array.from(new Set(oldIds.map((id) => id.trim()).filter(Boolean)))
    if (uniqueOldIds.length === 0) {
      throw new Error('至少需要提供一个待纠偏的记忆 ID')
    }
    const reason = input.reason.trim()
    if (!reason) throw new Error('纠偏或替代原因 reason 不能为空')
    const intoId = input.intoId?.trim() || undefined
    if (intoId && input.replacement) {
      throw new Error('不能同时指定 --into 已有目标记忆与新建替代记忆字段（title/content）')
    }

    return this.db.transaction(() => {
      const callerBotId = input.callerBotId?.trim() || undefined
      const oldEntries: LarkMemoryEntry[] = []
      for (const oldId of uniqueOldIds) {
        const existing = this.get(oldId)
        if (!existing) {
          throw new MemoryStateError('memory_not_found', `记忆条目 "${oldId}" 不存在`, 404)
        }
        if (
          callerBotId &&
          existing.botId !== callerBotId &&
          !matchesTrustedPeerMemoryEntry(existing, input.trustedPeerScopes)
        ) {
          throw new MemoryStateError(
            'memory_cross_bot_forbidden',
            `记忆条目 "${existing.id}" 属于其他智能体，禁止跨智能体纠偏或替代`,
            403,
          )
        }
        if (existing.status !== 'active') {
          throw new MemoryStateError(
            'memory_not_active',
            `记忆条目 "${existing.id}" 当前状态为 "${existing.status}"，仅支持对有效（active）记忆发起纠偏或替代`,
            409,
          )
        }
        oldEntries.push(existing)
      }

      const oldIdSet = new Set(oldEntries.map((e) => e.id))

      if (intoId) {
        if (oldIdSet.has(intoId)) {
          throw new Error(`目标记忆 "${intoId}" 不能同时出现在待替代列表中`)
        }
        const target = this.get(intoId)
        if (!target) {
          throw new MemoryStateError('memory_not_found', `目标记忆条目 "${intoId}" 不存在`, 404)
        }
        if (target.status !== 'active') {
          throw new MemoryStateError(
            'memory_not_active',
            `目标记忆条目 "${target.id}" 当前状态为 "${target.status}"，仅支持合并至有效（active）记忆`,
            409,
          )
        }
        if (
          callerBotId &&
          target.botId !== callerBotId &&
          !matchesTrustedPeerMemoryEntry(target, input.trustedPeerScopes)
        ) {
          throw new MemoryStateError(
            'memory_cross_bot_forbidden',
            `目标记忆条目 "${target.id}" 属于其他智能体，禁止跨智能体合并`,
            403,
          )
        }
        if (callerBotId) {
          for (const old of oldEntries) {
            if (old.botId === callerBotId) continue
            if (
              target.scope === 'bot' ||
              !matchesTrustedPeerMemoryEntry(
                { botId: old.botId, scope: target.scope, scopeId: target.scopeId },
                input.trustedPeerScopes,
              )
            ) {
              throw new MemoryStateError(
                'memory_cross_bot_forbidden',
                `禁止将其他智能体的共享记忆纠偏至非互信作用域（${target.scope}:${target.scopeId}）`,
                403,
              )
            }
          }
        }
        const markStmt = this.db.prepare(
          `UPDATE memory_entries
           SET status = 'superseded', superseded_by = ?, superseded_at_ms = ?,
               supersede_reason = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        const updatedOldEntries: LarkMemoryEntry[] = []
        for (const old of oldEntries) {
          markStmt.run(target.id, nowMs, reason, nowMs, old.id)
          const updated = this.get(old.id)!
          this.syncFts(updated)
          updatedOldEntries.push(updated)
        }
        return {
          oldEntries: updatedOldEntries,
          replacementEntry: target,
          targetMode: 'existing',
        }
      }

      if (input.replacement) {
        const primary = oldEntries[0]!
        const repOwnerBotId = callerBotId || primary.botId
        const repScope = LarkMemoryScopeSchema.parse(input.replacement.scope ?? primary.scope)
        const repScopeId =
          repScope === 'bot'
            ? ''
            : normalizeMemoryScopeId(repScope, input.replacement.scopeId ?? primary.scopeId)
        if (repScope !== 'bot' && !repScopeId) {
          throw new Error(`scope="${repScope}" 必须提供有效的 scopeId`)
        }
        if (callerBotId) {
          for (const old of oldEntries) {
            if (old.botId === callerBotId) continue
            if (
              repScope === 'bot' ||
              !matchesTrustedPeerMemoryEntry(
                { botId: old.botId, scope: repScope, scopeId: repScopeId },
                input.trustedPeerScopes,
              )
            ) {
              throw new MemoryStateError(
                'memory_cross_bot_forbidden',
                `禁止将其他智能体的共享记忆纠偏至非互信作用域（${repScope}:${repScopeId}）`,
                403,
              )
            }
          }
        }
        const repTitle = sanitizeTitle(input.replacement.title)
        const repTitleKey = normalizeMemoryTitleKey(repTitle)
        const checkBotIds = new Set<string>([repOwnerBotId, ...oldEntries.map((e) => e.botId)])
        for (const checkBotId of checkBotIds) {
          const conflict = this.findActiveTitleConflict(
            checkBotId,
            repScope,
            repScopeId,
            repTitleKey,
            oldIdSet,
          )
          if (conflict) {
            throw new MemoryStateError(
              'memory_active_title_conflict',
              `目标作用域下已存在同标题有效记忆（${conflict}），请更换替代标题或直接更新该条目`,
              409,
            )
          }
        }

        // Validate replacement content up front before mutating old entries (transaction also rolls back on throw).
        sanitizeContent(input.replacement.content)

        // Mark all old entries superseded before creating the replacement so reusing one of their titles never collides.
        const markInitialStmt = this.db.prepare(
          `UPDATE memory_entries
           SET status = 'superseded', superseded_at_ms = ?, supersede_reason = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        for (const old of oldEntries) {
          markInitialStmt.run(nowMs, reason, nowMs, old.id)
        }
        const upserted = this.upsert(
          {
            ...input.replacement,
            botId: repOwnerBotId,
            scope: repScope,
            scopeId: repScopeId,
            ...(input.trustedPeerScopes ? { trustedPeerScopes: input.trustedPeerScopes } : {}),
          },
          nowMs,
        )
        const linkStmt = this.db.prepare(
          'UPDATE memory_entries SET superseded_by = ? WHERE id = ?',
        )
        const updatedOldEntries: LarkMemoryEntry[] = []
        for (const old of oldEntries) {
          linkStmt.run(upserted.entry.id, old.id)
          const updated = this.get(old.id)!
          this.syncFts(updated)
          updatedOldEntries.push(updated)
        }
        return {
          oldEntries: updatedOldEntries,
          replacementEntry: upserted.entry,
          targetMode: 'created',
        }
      }

      const markOnlyStmt = this.db.prepare(
        `UPDATE memory_entries
         SET status = 'superseded', superseded_at_ms = ?, supersede_reason = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      const updatedOldEntries: LarkMemoryEntry[] = []
      for (const old of oldEntries) {
        markOnlyStmt.run(nowMs, reason, nowMs, old.id)
        const updated = this.get(old.id)!
        this.syncFts(updated)
        updatedOldEntries.push(updated)
      }
      return {
        oldEntries: updatedOldEntries,
        targetMode: 'none',
      }
    })
  }

  archive(id: string, reason?: string, nowMs = Date.now()): LarkMemoryEntry | undefined {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) return undefined
      const note = reason?.trim() || existing.supersedeReason || null
      this.db
        .prepare(
          `UPDATE memory_entries
           SET status = 'archived', supersede_reason = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(note, nowMs, existing.id)
      const archived = this.get(existing.id)!
      this.syncFts(archived)
      return archived
    })
  }

  deleteHard(id: string): LarkMemoryEntry | undefined {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) return undefined
      this.db.prepare('DELETE FROM memory_entries WHERE id = ?').run(existing.id)
      this.db.prepare('DELETE FROM memory_entries_fts WHERE entry_id = ?').run(existing.id)
      this.recordFtsWrite()
      return existing
    })
  }

  /**
   * Physically prunes historical (`superseded` / `archived`) memories older than `retentionDays`
   * along with any residual FTS5 rows, and optimizes the FTS index when rows were removed.
   * Active memories are never touched.
   */
  pruneHistoricalMemories(retentionDays = 90, nowMs = Date.now()): number {
    const safeDays = Math.max(1, Math.floor(retentionDays))
    const cutoffMs = nowMs - safeDays * 24 * 60 * 60_000
    return this.db.transaction(() => {
      const staleRows = this.db
        .prepare(
          `SELECT id FROM memory_entries
           WHERE status IN ('superseded', 'archived') AND updated_at_ms < ?`,
        )
        .all(cutoffMs) as Array<{ id: string }>
      if (staleRows.length === 0) return 0
      const delEntry = this.db.prepare('DELETE FROM memory_entries WHERE id = ?')
      const delFts = this.db.prepare('DELETE FROM memory_entries_fts WHERE entry_id = ?')
      for (const row of staleRows) {
        delEntry.run(row.id)
        delFts.run(row.id)
      }
      this.optimizeFts()
      return staleRows.length
    })
  }

  optimizeFts(): void {
    this.db
      .prepare("INSERT INTO memory_entries_fts(memory_entries_fts) VALUES ('optimize')")
      .run()
    this.ftsWriteCount = 0
  }

  recordRecalls(ids: readonly string[], nowMs = Date.now()): void {
    if (ids.length === 0) return
    this.db.transaction(() => {
      const stmt = this.db.prepare(
        'UPDATE memory_entries SET recall_count = recall_count + 1, last_recalled_ms = ? WHERE id = ?',
      )
      for (const id of ids) {
        stmt.run(nowMs, id)
      }
    })
  }

  /**
   * Lightweight verification touch: advances `last_verified_ms` for still-accurate
   * active memories without modifying content, title, or `updated_at_ms`.
   */
  verifyEntries(
    ids: readonly string[],
    options: {
      readonly botId?: string
      readonly trustedPeerScopes?: readonly TrustedMemoryPeerScope[]
    } = {},
    nowMs = Date.now(),
  ): {
    readonly verifiedIds: readonly string[]
    readonly missingIds: readonly string[]
    readonly touchedBotIds: readonly string[]
  } {
    const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)))
    if (uniqueIds.length === 0) {
      return { verifiedIds: [], missingIds: [], touchedBotIds: [] }
    }
    const expectedBotId = options.botId?.trim() || undefined
    return this.db.transaction(() => {
      const verifiedIds: string[] = []
      const missingIds: string[] = []
      const touchedBots = new Set<string>()
      const updateStmt = this.db.prepare(
        "UPDATE memory_entries SET last_verified_ms = ? WHERE id = ? AND status = 'active'",
      )
      for (const id of uniqueIds) {
        const existing = this.get(id)
        if (!existing || existing.status !== 'active') {
          missingIds.push(id)
          continue
        }
        if (
          expectedBotId &&
          existing.botId !== expectedBotId &&
          !matchesTrustedPeerMemoryEntry(existing, options.trustedPeerScopes)
        ) {
          throw new Error(`记忆条目 "${existing.id}" 属于其他智能体，禁止跨智能体核验`)
        }
        updateStmt.run(nowMs, existing.id)
        verifiedIds.push(existing.id)
        touchedBots.add(existing.botId)
      }
      return {
        verifiedIds,
        missingIds,
        touchedBotIds: [...touchedBots],
      }
    })
  }

  private findActiveTitleConflict(
    botId: string,
    scope: LarkMemoryScope,
    scopeId: string,
    titleKey: string,
    excludeId: string | ReadonlySet<string>,
  ): string | undefined {
    if (typeof excludeId === 'string') {
      const row = this.db
        .prepare(
          `SELECT id FROM memory_entries
           WHERE bot_id = ? AND scope = ? AND scope_id = ? AND title_key = ?
             AND status = 'active' AND id != ?
           LIMIT 1`,
        )
        .get(botId, scope, scopeId, titleKey, excludeId) as { id?: string } | undefined
      return row?.id?.trim() || undefined
    }
    const excluded = Array.from(excludeId)
    if (excluded.length === 0) {
      const row = this.db
        .prepare(
          `SELECT id FROM memory_entries
           WHERE bot_id = ? AND scope = ? AND scope_id = ? AND title_key = ?
             AND status = 'active'
           LIMIT 1`,
        )
        .get(botId, scope, scopeId, titleKey) as { id?: string } | undefined
      return row?.id?.trim() || undefined
    }
    const placeholders = excluded.map(() => '?').join(', ')
    const row = this.db
      .prepare(
        `SELECT id FROM memory_entries
         WHERE bot_id = ? AND scope = ? AND scope_id = ? AND title_key = ?
           AND status = 'active' AND id NOT IN (${placeholders})
         LIMIT 1`,
      )
      .get(botId, scope, scopeId, titleKey, ...excluded) as { id?: string } | undefined
    return row?.id?.trim() || undefined
  }

  private applySupersedeTarget(
    botId: string,
    replacementId: string,
    replacementScope: LarkMemoryScope,
    replacementScopeId: string,
    rawSupersedesId: string | undefined,
    rawReason: string | undefined,
    nowMs: number,
    trustedPeerScopes?: readonly TrustedMemoryPeerScope[],
  ): LarkMemoryEntry | undefined {
    const targetId = rawSupersedesId?.trim()
    if (!targetId) return undefined
    const old = this.get(targetId)
    if (!old || old.id === replacementId) return undefined
    if (old.botId !== botId) {
      if (!matchesTrustedPeerMemoryEntry(old, trustedPeerScopes)) {
        throw new MemoryStateError(
          'memory_cross_bot_forbidden',
          `记忆条目 "${old.id}" 属于其他智能体，禁止跨智能体纠偏或替代`,
          403,
        )
      }
      if (
        replacementScope === 'bot' ||
        !matchesTrustedPeerMemoryEntry(
          { botId: old.botId, scope: replacementScope, scopeId: replacementScopeId },
          trustedPeerScopes,
        )
      ) {
        throw new MemoryStateError(
          'memory_cross_bot_forbidden',
          `禁止将其他智能体的共享记忆纠偏至非互信作用域（${replacementScope}:${replacementScopeId}）`,
          403,
        )
      }
    }
    if (old.status !== 'active') {
      throw new MemoryStateError(
        'memory_not_active',
        `记忆条目 "${old.id}" 当前状态为 "${old.status}"，仅支持对有效（active）记忆发起纠偏或替代`,
        409,
      )
    }
    this.db
      .prepare(
        `UPDATE memory_entries
         SET status = 'superseded', superseded_by = ?, superseded_at_ms = ?,
             supersede_reason = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(replacementId, nowMs, rawReason?.trim() || '已被新结论替代', nowMs, old.id)
    const superseded = this.get(old.id)
    if (superseded) this.syncFts(superseded)
    return superseded
  }

  getSummaryStats(botId?: string): {
    readonly activeCount: number
    readonly pinnedCount: number
    readonly totalRecalls: number
  } {
    const sql = botId
      ? `SELECT
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_cnt,
           SUM(CASE WHEN status = 'active' AND pinned = 1 THEN 1 ELSE 0 END) AS pinned_cnt,
           SUM(recall_count) AS total_recalls
         FROM memory_entries
         WHERE bot_id = ?`
      : `SELECT
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_cnt,
           SUM(CASE WHEN status = 'active' AND pinned = 1 THEN 1 ELSE 0 END) AS pinned_cnt,
           SUM(recall_count) AS total_recalls
         FROM memory_entries`
    const row = (botId ? this.db.prepare(sql).get(botId) : this.db.prepare(sql).get()) as
      | { active_cnt?: number | null; pinned_cnt?: number | null; total_recalls?: number | null }
      | undefined
    return {
      activeCount: Number(row?.active_cnt ?? 0),
      pinnedCount: Number(row?.pinned_cnt ?? 0),
      totalRecalls: Number(row?.total_recalls ?? 0),
    }
  }

  getObservabilityDetail(options: {
    readonly botId?: string
    readonly fromMs: number
    readonly toMs: number
    readonly topLimit?: number
  }): {
    readonly activeCount: number
    readonly pinnedCount: number
    readonly totalRecalls: number
    readonly supersededCount: number
    readonly archivedCount: number
    readonly createdInWindow: number
    readonly updatedInWindow: number
    readonly recalledEntriesCount: number
    readonly recalledInWindowCount: number
    readonly recallCoveragePct: number
    readonly byType: {
      readonly feedback: number
      readonly project: number
      readonly user: number
      readonly reference: number
    }
    readonly byScope: {
      readonly bot: number
      readonly workspace: number
      readonly chat: number
    }
    readonly topRecalled: ReadonlyArray<{
      readonly id: string
      readonly botId: string
      readonly title: string
      readonly type: 'feedback' | 'user' | 'project' | 'reference'
      readonly scope: 'bot' | 'chat' | 'workspace'
      readonly pinned: boolean
      readonly recallCount: number
      readonly lastRecalledMs?: number
    }>
  } {
    const cleanBotId = options.botId?.trim() || ''
    const whereClause = cleanBotId ? 'WHERE bot_id = ?' : ''
    const params: Array<string | number> = [
      options.fromMs,
      options.toMs,
      options.fromMs,
      options.toMs,
      options.fromMs,
      options.toMs,
      ...(cleanBotId ? [cleanBotId] : []),
    ]
    const agg = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_cnt,
           SUM(CASE WHEN status = 'active' AND pinned = 1 THEN 1 ELSE 0 END) AS pinned_cnt,
           SUM(recall_count) AS total_recalls,
           SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS superseded_cnt,
           SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived_cnt,
           SUM(CASE WHEN created_at_ms >= ? AND created_at_ms < ? THEN 1 ELSE 0 END) AS created_in_win,
           SUM(CASE WHEN updated_at_ms >= ? AND updated_at_ms < ? THEN 1 ELSE 0 END) AS updated_in_win,
           SUM(CASE WHEN status = 'active' AND recall_count > 0 THEN 1 ELSE 0 END) AS recalled_entries,
           SUM(CASE WHEN status = 'active' AND last_recalled_ms IS NOT NULL AND last_recalled_ms >= ? AND last_recalled_ms < ? THEN 1 ELSE 0 END) AS recalled_in_win,
           SUM(CASE WHEN status = 'active' AND type = 'feedback' THEN 1 ELSE 0 END) AS type_feedback,
           SUM(CASE WHEN status = 'active' AND type = 'project' THEN 1 ELSE 0 END) AS type_project,
           SUM(CASE WHEN status = 'active' AND type = 'user' THEN 1 ELSE 0 END) AS type_user,
           SUM(CASE WHEN status = 'active' AND type = 'reference' THEN 1 ELSE 0 END) AS type_reference,
           SUM(CASE WHEN status = 'active' AND scope = 'bot' THEN 1 ELSE 0 END) AS scope_bot,
           SUM(CASE WHEN status = 'active' AND scope = 'workspace' THEN 1 ELSE 0 END) AS scope_workspace,
           SUM(CASE WHEN status = 'active' AND scope = 'chat' THEN 1 ELSE 0 END) AS scope_chat
         FROM memory_entries
         ${whereClause}`,
      )
      .get(...params) as Record<string, number | null | undefined> | undefined

    const activeCount = Number(agg?.active_cnt ?? 0)
    const recalledEntriesCount = Number(agg?.recalled_entries ?? 0)
    const recallCoveragePct =
      activeCount > 0 ? Math.round((recalledEntriesCount / activeCount) * 1000) / 10 : 0

    const topLimit = Math.max(1, Math.min(20, Math.floor(options.topLimit ?? 6)))
    const topWhere = cleanBotId
      ? "WHERE bot_id = ? AND status = 'active' AND recall_count > 0"
      : "WHERE status = 'active' AND recall_count > 0"
    const topParams: Array<string | number> = cleanBotId ? [cleanBotId, topLimit] : [topLimit]
    const topRows = this.db
      .prepare(
        `SELECT id, bot_id, title, type, scope, pinned, recall_count, last_recalled_ms
         FROM memory_entries
         ${topWhere}
         ORDER BY recall_count DESC, COALESCE(last_recalled_ms, 0) DESC, pinned DESC
         LIMIT ?`,
      )
      .all(...topParams) as Array<{
      id: string
      bot_id: string
      title: string
      type: string
      scope: string
      pinned: number
      recall_count: number
      last_recalled_ms: number | null
    }>

    return {
      activeCount,
      pinnedCount: Number(agg?.pinned_cnt ?? 0),
      totalRecalls: Number(agg?.total_recalls ?? 0),
      supersededCount: Number(agg?.superseded_cnt ?? 0),
      archivedCount: Number(agg?.archived_cnt ?? 0),
      createdInWindow: Number(agg?.created_in_win ?? 0),
      updatedInWindow: Number(agg?.updated_in_win ?? 0),
      recalledEntriesCount,
      recalledInWindowCount: Number(agg?.recalled_in_win ?? 0),
      recallCoveragePct,
      byType: {
        feedback: Number(agg?.type_feedback ?? 0),
        project: Number(agg?.type_project ?? 0),
        user: Number(agg?.type_user ?? 0),
        reference: Number(agg?.type_reference ?? 0),
      },
      byScope: {
        bot: Number(agg?.scope_bot ?? 0),
        workspace: Number(agg?.scope_workspace ?? 0),
        chat: Number(agg?.scope_chat ?? 0),
      },
      topRecalled: topRows.map((r) => ({
        id: r.id,
        botId: r.bot_id,
        title: r.title,
        type:
          r.type === 'feedback' || r.type === 'user' || r.type === 'project' || r.type === 'reference'
            ? r.type
            : 'project',
        scope: r.scope === 'chat' || r.scope === 'workspace' ? r.scope : 'bot',
        pinned: Boolean(r.pinned),
        recallCount: Number(r.recall_count ?? 0),
        ...(r.last_recalled_ms !== null && Number(r.last_recalled_ms) > 0
          ? { lastRecalledMs: Number(r.last_recalled_ms) }
          : {}),
      })),
    }
  }

  private syncFts(entry: LarkMemoryEntry): void {
    this.db.prepare('DELETE FROM memory_entries_fts WHERE entry_id = ?').run(entry.id)
    if (entry.status === 'active') {
      this.db
        .prepare(
          'INSERT INTO memory_entries_fts (entry_id, bot_id, title, content, tags) VALUES (?, ?, ?, ?, ?)',
        )
        .run(entry.id, entry.botId, entry.title, entry.content, entry.tags.join(' '))
    }
    this.recordFtsWrite()
  }

  private recordFtsWrite(): void {
    this.ftsWriteCount += 1
    if (this.ftsWriteCount >= MemoryRepo.FTS_OPTIMIZE_WRITE_INTERVAL) {
      this.optimizeFts()
    }
  }

  private hydrate(row: MemoryRow): LarkMemoryEntry {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      scope: LarkMemoryScopeSchema.parse(row.scope),
      scopeId: String(row.scope_id ?? ''),
      type: LarkMemoryTypeSchema.parse(row.type),
      title: String(row.title),
      content: String(row.content),
      tags: parseTagsJson(row.tags_json),
      confidence: LarkMemoryConfidenceSchema.parse(row.confidence),
      pinned: Boolean(row.pinned),
      status: LarkMemoryStatusSchema.parse(row.status),
      ...(row.source_session_id ? { sourceSessionId: String(row.source_session_id) } : {}),
      ...(row.superseded_by ? { supersededBy: String(row.superseded_by) } : {}),
      ...(typeof row.superseded_at_ms === 'number'
        ? { supersededAtMs: Number(row.superseded_at_ms) }
        : {}),
      ...(row.supersede_reason ? { supersedeReason: String(row.supersede_reason) } : {}),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      lastVerifiedAtMs: Number(row.last_verified_ms),
      ...(typeof row.last_recalled_ms === 'number'
        ? { lastRecalledAtMs: Number(row.last_recalled_ms) }
        : {}),
      recallCount: Number(row.recall_count ?? 0),
    }
  }
}
