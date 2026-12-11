import {
  extractMemoryQueryTerms,
  isFilesystemRootPath,
  listWorkspaceAncestorPaths,
  normalizeMemoryScopeId,
  type LarkMemoryScope,
  type LarkMemoryStatus,
  type LarkMemoryType,
  type TrustedMemoryPeerScope,
} from '@workmate/channel-lark'

export type MemorySortBy = 'priority' | 'recent' | 'recall'

export interface MemoryFilterOptions {
  readonly botId?: string
  readonly trustedPeerScopes?: readonly TrustedMemoryPeerScope[]
  readonly scope?: LarkMemoryScope
  readonly scopeId?: string
  readonly type?: LarkMemoryType
  readonly status?: LarkMemoryStatus | 'all' | 'history'
  readonly pinned?: boolean
  readonly tag?: string
}

export interface ParsedMemorySearchQuery {
  readonly allTokens: readonly string[]
  readonly ftsMatchQuery?: string
  readonly shortTokens: readonly string[]
}

export interface CjkSubtermFallbackPlan {
  readonly terms: readonly string[]
  readonly minMatch: number
}

const MAX_SEARCH_TOKENS = 8
const MAX_FALLBACK_SUBTERMS = 20
const CJK_FALLBACK_TRIGGER_RE =
  /(?:[\u3400-\u9fff]{4,}|[\u3400-\u9fff]{2,}[A-Za-z0-9]|[A-Za-z0-9][\u3400-\u9fff]{2,})/

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * Splits a search string into normalized unique tokens, keeping >=3-char tokens for
 * SQLite FTS5 trigram MATCH while preserving 1..2-char tokens (e.g. CJK bigrams like
 * "限流", "发版", or ASCII codes like "PR") so mixed queries never silently drop short terms.
 * Also splits unspaced ASCII/CJK transitions (e.g. "WorkMate记忆库" -> "WorkMate", "记忆库").
 */
export function parseMemorySearchQuery(raw: string): ParsedMemorySearchQuery {
  const seen = new Set<string>()
  const allTokens: string[] = []
  const spaced = raw
    .trim()
    .replace(/([A-Za-z0-9])([\u3400-\u9fff])/g, '$1 $2')
    .replace(/([\u3400-\u9fff])([A-Za-z0-9])/g, '$1 $2')

  for (const part of spaced.split(/\s+/)) {
    const clean = part.replace(/"/g, '').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    allTokens.push(clean)
    if (allTokens.length >= MAX_SEARCH_TOKENS) break
  }

  const ftsTokens: string[] = []
  const shortTokens: string[] = []
  for (const token of allTokens) {
    if (token.length >= 3) {
      ftsTokens.push(token)
    } else {
      shortTokens.push(token)
    }
  }

  return {
    allTokens,
    ...(ftsTokens.length > 0
      ? { ftsMatchQuery: ftsTokens.map((t) => `"${t}"`).join(' AND ') }
      : {}),
    shortTokens,
  }
}

/**
 * Builds a bounded CJK/ASCII sub-term fallback plan when an exact FTS5/LIKE query
 * returns 0 hits for an unspaced continuous Chinese or mixed phrase (e.g. "小队协作防循环"
 * matching "小队协作的防循环机制").
 */
export function buildCjkSubtermFallbackPlan(raw: string): CjkSubtermFallbackPlan | null {
  const trimmed = raw.trim()
  if (!trimmed || !CJK_FALLBACK_TRIGGER_RE.test(trimmed)) return null

  const extracted = extractMemoryQueryTerms(trimmed)
  const seen = new Set<string>()
  const terms: string[] = []
  for (const term of [...extracted.asciiTokens, ...extracted.cjkBigrams]) {
    const clean = term.trim().toLowerCase()
    if (clean.length < 2 || seen.has(clean)) continue
    seen.add(clean)
    terms.push(clean)
    if (terms.length >= MAX_FALLBACK_SUBTERMS) break
  }
  if (terms.length < 2) return null

  const minMatch = Math.min(terms.length, Math.max(2, Math.ceil(terms.length * 0.5)))
  return { terms, minMatch }
}

/**
 * Builds an index-friendly SQL predicate matching a workspace `scope_id` against a
 * normalized non-root directory (exact + proper descendants + non-root ancestors).
 */
export function buildWorkspaceScopePredicateSql(
  normalizedDir: string,
  params: Array<string | number>,
  prefix = '',
): string {
  const clauses: string[] = [`${prefix}scope_id = ?`]
  params.push(normalizedDir)
  if (!isFilesystemRootPath(normalizedDir)) {
    // Match proper descendants (`<dir>/...`) via case-sensitive B-tree range scan ('/' = 0x2F, '0' = 0x30).
    clauses.push(`(${prefix}scope_id > ? AND ${prefix}scope_id < ?)`)
    params.push(`${normalizedDir}/`, `${normalizedDir}0`)
    const ancestors = listWorkspaceAncestorPaths(normalizedDir)
    if (ancestors.length > 0) {
      clauses.push(`${prefix}scope_id IN (${ancestors.map(() => '?').join(', ')})`)
      params.push(...ancestors)
    }
  }
  return `(${clauses.join(' OR ')})`
}

/**
 * Builds the strict `(bot_id, scope, scope_id)` SQL visibility predicate for a single bot
 * plus its mutually trusted local peers. Peer `scope = 'bot'` rows are NEVER matched.
 */
export function buildTrustedBotVisibilitySql(
  botId: string,
  trustedPeerScopes: readonly TrustedMemoryPeerScope[] | undefined,
  params: Array<string | number>,
  prefix = '',
): string {
  const cleanBotId = botId.trim()
  const branches: string[] = [`${prefix}bot_id = ?`]
  params.push(cleanBotId)

  if (trustedPeerScopes && trustedPeerScopes.length > 0) {
    for (const peer of trustedPeerScopes) {
      const peerBotId = peer.botId.trim()
      if (!peerBotId || peerBotId === cleanBotId) continue

      const peerScopeClauses: string[] = []
      const peerParams: Array<string | number> = []

      const cleanChatIds = peer.chatIds.map((id) => id.trim()).filter(Boolean)
      if (cleanChatIds.length > 0) {
        peerScopeClauses.push(
          `(${prefix}scope = 'chat' AND ${prefix}scope_id IN (${cleanChatIds.map(() => '?').join(', ')}))`,
        )
        peerParams.push(...cleanChatIds)
      }

      const wsClauses: string[] = []
      for (const rawDir of peer.workspaceDirs) {
        const dir = normalizeMemoryScopeId('workspace', rawDir)
        if (!dir || isFilesystemRootPath(dir)) continue
        wsClauses.push(buildWorkspaceScopePredicateSql(dir, peerParams, prefix))
      }
      if (wsClauses.length > 0) {
        peerScopeClauses.push(`(${prefix}scope = 'workspace' AND (${wsClauses.join(' OR ')}))`)
      }

      if (peerScopeClauses.length > 0) {
        branches.push(`(${prefix}bot_id = ? AND (${peerScopeClauses.join(' OR ')}))`)
        params.push(peerBotId, ...peerParams)
      }
    }
  }

  return branches.length === 1 ? branches[0]! : `(${branches.join(' OR ')})`
}

export function isActiveOnlyMemoryStatus(status?: MemoryFilterOptions['status']): boolean {
  return !status || status === 'active'
}

export function appendMemoryFilterClauses(
  where: string[],
  params: Array<string | number>,
  options: MemoryFilterOptions,
  prefix = '',
): void {
  if (options.botId?.trim()) {
    where.push(
      buildTrustedBotVisibilitySql(options.botId.trim(), options.trustedPeerScopes, params, prefix),
    )
  }
  if (options.scope) {
    where.push(`${prefix}scope = ?`)
    params.push(options.scope)
  }
  if (options.scopeId !== undefined && options.scopeId.trim() !== '') {
    const normalized = options.scope
      ? normalizeMemoryScopeId(options.scope, options.scopeId)
      : options.scopeId.trim()
    where.push(`${prefix}scope_id = ?`)
    params.push(normalized)
  }
  if (options.type) {
    where.push(`${prefix}type = ?`)
    params.push(options.type)
  }
  if (options.pinned === true) {
    where.push(`${prefix}pinned = 1`)
  } else if (options.pinned === false) {
    where.push(`${prefix}pinned = 0`)
  }
  if (options.tag?.trim()) {
    where.push(
      `EXISTS (SELECT 1 FROM json_each(${prefix}tags_json) WHERE LOWER(TRIM(value)) = ?)`,
    )
    params.push(options.tag.trim().toLowerCase())
  }
  if (options.status === 'history') {
    where.push(`${prefix}status != 'active'`)
  } else if (options.status && options.status !== 'all') {
    where.push(`${prefix}status = ?`)
    params.push(options.status)
  } else if (!options.status) {
    where.push(`${prefix}status = 'active'`)
  }
}

export function appendTokenLikeClauses(
  where: string[],
  params: Array<string | number>,
  tokens: readonly string[],
  options: { readonly prefix?: string; readonly includeMetadataFields?: boolean } = {},
): void {
  const p = options.prefix ?? ''
  for (const token of tokens) {
    const pattern = `%${escapeLikePattern(token.toLowerCase())}%`
    if (options.includeMetadataFields) {
      where.push(
        `(LOWER(${p}title) LIKE ? ESCAPE '\\' OR LOWER(${p}content) LIKE ? ESCAPE '\\' OR LOWER(${p}tags_json) LIKE ? ESCAPE '\\' OR LOWER(${p}id) LIKE ? ESCAPE '\\' OR LOWER(${p}scope_id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(${p}supersede_reason, '')) LIKE ? ESCAPE '\\')`,
      )
      params.push(pattern, pattern, pattern, pattern, pattern, pattern)
    } else {
      where.push(
        `(LOWER(${p}title) LIKE ? ESCAPE '\\' OR LOWER(${p}content) LIKE ? ESCAPE '\\' OR LOWER(${p}tags_json) LIKE ? ESCAPE '\\')`,
      )
      params.push(pattern, pattern, pattern)
    }
  }
}

export function buildMemoryOrderBySql(
  sortBy: MemorySortBy | undefined,
  options: { readonly prefix?: string; readonly ftsRank?: boolean } = {},
): string {
  const p = options.prefix ?? ''
  if (sortBy === 'recent') {
    return `${p}last_verified_ms DESC, ${p}updated_at_ms DESC`
  }
  if (sortBy === 'recall') {
    return `${p}recall_count DESC, ${p}pinned DESC, ${p}last_verified_ms DESC`
  }
  if (options.ftsRank) {
    return `${p}pinned DESC, bm25(memory_entries_fts), ${p}last_verified_ms DESC`
  }
  if (sortBy === 'priority') {
    return `${p}pinned DESC, CASE ${p}type WHEN 'feedback' THEN 0 WHEN 'user' THEN 1 WHEN 'project' THEN 2 ELSE 3 END ASC, ${p}last_verified_ms DESC, ${p}updated_at_ms DESC`
  }
  return `${p}pinned DESC, ${p}last_verified_ms DESC, ${p}updated_at_ms DESC`
}
