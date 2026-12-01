import {
  normalizeMemoryScopeId,
  type LarkMemoryScope,
  type LarkMemoryStatus,
  type LarkMemoryType,
} from '@workmate/channel-lark'

export type MemorySortBy = 'priority' | 'recent' | 'recall'

export interface MemoryFilterOptions {
  readonly botId?: string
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

const MAX_SEARCH_TOKENS = 8

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * Splits a search string into normalized unique tokens, keeping >=3-char tokens for
 * SQLite FTS5 trigram MATCH while preserving 1..2-char tokens (e.g. CJK bigrams like
 * "限流", "发版", or ASCII codes like "PR") so mixed queries never silently drop short terms.
 */
export function parseMemorySearchQuery(raw: string): ParsedMemorySearchQuery {
  const seen = new Set<string>()
  const allTokens: string[] = []
  for (const part of raw.trim().split(/\s+/)) {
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
    where.push(`${prefix}bot_id = ?`)
    params.push(options.botId.trim())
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
