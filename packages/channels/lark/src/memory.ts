import { z } from 'zod'
import { expandWorkingDir } from './types.js'
import { escapeXmlAttr } from './xml-attr.js'

export const MEMORY_MAX_TITLE_CHARS = 100
export const MEMORY_MAX_CONTENT_CHARS = 1200
export const MEMORY_MAX_TAGS = 8
export const MEMORY_LAYER1_MAX_ENTRIES = 25
export const MEMORY_LAYER1_MAX_CHARS = 2000
export const MEMORY_LAYER1_MAX_EXPANDED = 2
export const MEMORY_LAYER1_EXPANDED_EXCERPT_CHARS = 180
export const MEMORY_LAYER1_MIN_QUERY_SCORE = 4
export const MEMORY_MARKDOWN_MAX_LINES = 200
export const MEMORY_MARKDOWN_MAX_CHARS = 24_000
export const MEMORY_MARKDOWN_HOOK_CHARS = 60

export const LarkMemoryTypeSchema = z.enum(['user', 'feedback', 'project', 'reference'])
export type LarkMemoryType = z.infer<typeof LarkMemoryTypeSchema>

export const LarkMemoryScopeSchema = z.enum(['bot', 'chat', 'workspace'])
export type LarkMemoryScope = z.infer<typeof LarkMemoryScopeSchema>

export const LarkMemoryStatusSchema = z.enum(['active', 'superseded', 'archived'])
export type LarkMemoryStatus = z.infer<typeof LarkMemoryStatusSchema>

export const LarkMemoryConfidenceSchema = z.enum(['high', 'medium'])
export type LarkMemoryConfidence = z.infer<typeof LarkMemoryConfidenceSchema>

export const LarkMemoryEntrySchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  scope: LarkMemoryScopeSchema.default('bot'),
  scopeId: z.string().default(''),
  type: LarkMemoryTypeSchema,
  title: z.string().min(1).max(MEMORY_MAX_TITLE_CHARS),
  content: z.string().min(1).max(MEMORY_MAX_CONTENT_CHARS),
  tags: z.array(z.string().min(1).max(40)).max(MEMORY_MAX_TAGS).default([]),
  confidence: LarkMemoryConfidenceSchema.default('high'),
  pinned: z.boolean().default(false),
  status: LarkMemoryStatusSchema.default('active'),
  sourceSessionId: z.string().optional(),
  supersededBy: z.string().optional(),
  supersededAtMs: z.number().int().nonnegative().optional(),
  supersedeReason: z.string().optional(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  lastVerifiedAtMs: z.number().int().nonnegative(),
  lastRecalledAtMs: z.number().int().nonnegative().optional(),
  recallCount: z.number().int().nonnegative().default(0),
})
export type LarkMemoryEntry = z.infer<typeof LarkMemoryEntrySchema>

export const LarkMemoryMutationStatsSchema = z.object({
  created: z.number().int().nonnegative().default(0),
  updated: z.number().int().nonnegative().default(0),
  superseded: z.number().int().nonnegative().default(0),
  archived: z.number().int().nonnegative().default(0),
  verified: z.number().int().nonnegative().optional(),
})
export type LarkMemoryMutationStats = z.infer<typeof LarkMemoryMutationStatsSchema>

export const MEMORY_TYPE_LABELS: Readonly<Record<LarkMemoryType, string>> = {
  feedback: '纠偏与规范',
  user: '用户偏好',
  project: '项目决策',
  reference: '外部参考',
}

export const MEMORY_SCOPE_LABELS: Readonly<Record<LarkMemoryScope, string>> = {
  bot: '全局',
  chat: '群聊',
  workspace: '工作区',
}

const MEMORY_TYPE_PRIORITY: Readonly<Record<LarkMemoryType, number>> = {
  feedback: 0,
  user: 1,
  project: 2,
  reference: 3,
}

const DAY_MS = 24 * 60 * 60_000
const UTILITY_FRESHNESS_HALF_LIFE_DAYS = 14
const UTILITY_RECALL_HALF_LIFE_DAYS = 30
const UTILITY_SCORE_EPSILON = 1e-6

/**
 * Computes a bounded, deterministic utility score combining freshness decay (14-day half-life)
 * with recency-weighted recall reinforcement (30-day half-life) and confidence weighting.
 * When `recallCount === 0` and confidence matches, degrades monotonically to `lastVerifiedAtMs DESC`
 * so freshly verified entries retain a fair discovery window while frequently recalled entries
 * are never evicted by routine Dreaming verification touches on zero-recall items.
 */
export function computeMemoryUtilityScore(
  entry: Pick<
    LarkMemoryEntry,
    'lastVerifiedAtMs' | 'updatedAtMs' | 'lastRecalledAtMs' | 'recallCount' | 'confidence'
  >,
  nowMs = Date.now(),
): number {
  const daysSinceVerified = Math.max(0, (nowMs - entry.lastVerifiedAtMs) / DAY_MS)
  const freshness = Math.pow(0.5, daysSinceVerified / UTILITY_FRESHNESS_HALF_LIFE_DAYS)

  let recallScore = 0
  if (entry.recallCount > 0) {
    const recallAnchorMs = entry.lastRecalledAtMs ?? entry.updatedAtMs
    const daysSinceRecall = Math.max(0, (nowMs - recallAnchorMs) / DAY_MS)
    const recallDecay = Math.pow(0.5, daysSinceRecall / UTILITY_RECALL_HALF_LIFE_DAYS)
    recallScore = Math.log1p(entry.recallCount) * (0.35 + 0.65 * recallDecay)
  }

  const confidenceWeight = entry.confidence === 'medium' ? 0.85 : 1
  return (freshness + recallScore) * confidenceWeight
}

const MEMORY_TYPE_SOFT_BONUS: Readonly<Record<LarkMemoryType, number>> = {
  feedback: 0.9,
  user: 0.6,
  project: 0.3,
  reference: 0,
}

function resolveMemoryScopeBonus(
  entry: Pick<LarkMemoryEntry, 'scope'> & { readonly scopeId?: string },
  normalizedWorkingDir?: string,
): number {
  if (entry.scope === 'chat') return 1.2
  if (entry.scope === 'workspace') {
    if (!normalizedWorkingDir) return 0.6
    return matchWorkspaceScope(entry.scopeId ?? '', normalizedWorkingDir) === 'exact' ? 1.2 : 0.6
  }
  return 0
}

function computeMemoryCompositePriority(
  entry: Pick<
    LarkMemoryEntry,
    | 'type'
    | 'scope'
    | 'lastVerifiedAtMs'
    | 'updatedAtMs'
    | 'lastRecalledAtMs'
    | 'recallCount'
    | 'confidence'
  > & { readonly scopeId?: string },
  nowMs: number,
  normalizedWorkingDir?: string,
): number {
  return (
    resolveMemoryScopeBonus(entry, normalizedWorkingDir) +
    MEMORY_TYPE_SOFT_BONUS[entry.type] +
    computeMemoryUtilityScore(entry, nowMs)
  )
}

/**
 * Single source of truth priority comparator for Layer 1 slots, MEMORY.md mirror, and Dreaming
 * golden-slot audits:
 * - `pinned` entries always come first (hard guarantee).
 * - Unpinned entries rank by a soft composite score combining context scope specificity,
 *   gentle semantic type preference, and utility score (freshness + recall reinforcement) so
 *   exact `workspace`/`chat` `project`/`reference` memories are never permanently starved by
 *   large volumes of zero-recall global `feedback` entries.
 */
export function compareMemoryEntriesByPriority(
  a: Pick<
    LarkMemoryEntry,
    | 'pinned'
    | 'type'
    | 'scope'
    | 'lastVerifiedAtMs'
    | 'updatedAtMs'
    | 'lastRecalledAtMs'
    | 'recallCount'
    | 'confidence'
  > & { readonly scopeId?: string },
  b: Pick<
    LarkMemoryEntry,
    | 'pinned'
    | 'type'
    | 'scope'
    | 'lastVerifiedAtMs'
    | 'updatedAtMs'
    | 'lastRecalledAtMs'
    | 'recallCount'
    | 'confidence'
  > & { readonly scopeId?: string },
  nowMs = Date.now(),
  context?: Pick<MemoryRecallContext, 'workingDir'>,
): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  const normalizedWorkingDir = context?.workingDir
    ? normalizeMemoryScopeId('workspace', context.workingDir)
    : undefined
  const compositeDiff =
    computeMemoryCompositePriority(b, nowMs, normalizedWorkingDir) -
    computeMemoryCompositePriority(a, nowMs, normalizedWorkingDir)
  if (Math.abs(compositeDiff) > UTILITY_SCORE_EPSILON) return compositeDiff
  const typeDiff = MEMORY_TYPE_PRIORITY[a.type] - MEMORY_TYPE_PRIORITY[b.type]
  if (typeDiff !== 0) return typeDiff
  if (b.lastVerifiedAtMs !== a.lastVerifiedAtMs) return b.lastVerifiedAtMs - a.lastVerifiedAtMs
  return b.updatedAtMs - a.updatedAtMs
}

export function normalizeMemoryScopeId(scope: LarkMemoryScope, rawScopeId?: string): string {
  if (scope === 'bot') return ''
  const trimmed = (rawScopeId ?? '').trim()
  if (!trimmed) return ''
  if (scope === 'workspace') {
    const expanded = expandWorkingDir(trimmed) || trimmed
    return expanded.replace(/\/+$/, '') || '/'
  }
  return trimmed
}

export type WorkspaceScopeMatch = 'none' | 'exact' | 'related'

export function isFilesystemRootPath(normalizedDir: string): boolean {
  return normalizedDir === '/' || /^[a-zA-Z]:[\\/]?$/.test(normalizedDir)
}

/**
 * Lists proper ancestor directories of a normalized workspace path (nearest first),
 * excluding filesystem roots so `/` or bare drive roots never wildcard-expand.
 */
export function listWorkspaceAncestorPaths(normalizedDir: string): string[] {
  if (!normalizedDir || isFilesystemRootPath(normalizedDir)) return []
  const ancestors: string[] = []
  let current = normalizedDir
  while (true) {
    const slashIdx = current.lastIndexOf('/')
    if (slashIdx <= 0) break
    const parent = current.slice(0, slashIdx)
    if (!parent || isFilesystemRootPath(parent)) break
    ancestors.push(parent)
    current = parent
  }
  return ancestors
}

/**
 * Matches a workspace memory `scopeId` against a session `workingDir` on strict `/`
 * path-segment boundaries:
 * - `'exact'`: identical normalized directory
 * - `'related'`: proper parent or child directory (never wildcard-expanding filesystem roots)
 * - `'none'`: unrelated path or sibling prefix (e.g. `/a/repo` vs `/a/repo-v2`)
 */
export function matchWorkspaceScope(
  rawEntryScopeId: string,
  rawContextWorkingDir: string,
): WorkspaceScopeMatch {
  const entryDir = normalizeMemoryScopeId('workspace', rawEntryScopeId)
  const contextDir = normalizeMemoryScopeId('workspace', rawContextWorkingDir)
  if (!entryDir || !contextDir) return 'none'
  if (entryDir === contextDir) return 'exact'
  if (isFilesystemRootPath(entryDir) || isFilesystemRootPath(contextDir)) return 'none'
  if (entryDir.startsWith(`${contextDir}/`) || contextDir.startsWith(`${entryDir}/`)) {
    return 'related'
  }
  return 'none'
}

export function normalizeMemoryTitleKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ')
}

export function normalizeMemoryTags(rawTags?: readonly string[]): string[] {
  if (!rawTags || rawTags.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const tag of rawTags) {
    const clean = tag.trim().slice(0, 40)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(clean)
    if (result.length >= MEMORY_MAX_TAGS) break
  }
  return result
}

export function formatMemoryDateIso(timestampMs: number): string {
  const d = new Date(timestampMs)
  if (!Number.isFinite(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export interface TrustedMemoryPeerScope {
  readonly botId: string
  readonly chatIds: readonly string[]
  readonly workspaceDirs: readonly string[]
}

export interface MemoryRecallContext {
  readonly botId: string
  readonly chatId?: string
  readonly workingDir?: string
  readonly trustedPeerScopes?: readonly TrustedMemoryPeerScope[]
}

/**
 * Checks whether a non-owner memory entry falls strictly within a mutually trusted peer
 * `(botId, scope, scopeId)` 3-tuple. `scope === 'bot'` is NEVER shared across bots.
 */
export function matchesTrustedPeerMemoryEntry(
  entry: Pick<LarkMemoryEntry, 'botId' | 'scope' | 'scopeId'>,
  trustedPeerScopes?: readonly TrustedMemoryPeerScope[],
): boolean {
  if (!trustedPeerScopes || trustedPeerScopes.length === 0) return false
  if (entry.scope === 'bot') return false
  const peer = trustedPeerScopes.find((item) => item.botId === entry.botId)
  if (!peer) return false
  if (entry.scope === 'chat') {
    const cleanScopeId = entry.scopeId.trim()
    return Boolean(cleanScopeId && peer.chatIds.includes(cleanScopeId))
  }
  if (entry.scope === 'workspace') {
    const cleanScopeId = entry.scopeId.trim()
    if (!cleanScopeId || peer.workspaceDirs.length === 0) return false
    return peer.workspaceDirs.some((dir) => matchWorkspaceScope(cleanScopeId, dir) !== 'none')
  }
  return false
}

export function matchesMemoryContext(
  entry: Pick<LarkMemoryEntry, 'botId' | 'scope' | 'scopeId' | 'status'>,
  context: MemoryRecallContext,
): boolean {
  if (entry.status !== 'active') return false
  if (entry.botId === context.botId) {
    if (entry.scope === 'bot') return true
    if (entry.scope === 'chat') {
      return Boolean(context.chatId && entry.scopeId === context.chatId.trim())
    }
    if (entry.scope === 'workspace') {
      if (!context.workingDir) return false
      return matchWorkspaceScope(entry.scopeId, context.workingDir) !== 'none'
    }
    return false
  }
  if (!matchesTrustedPeerMemoryEntry(entry, context.trustedPeerScopes)) {
    return false
  }
  if (entry.scope === 'chat') {
    return Boolean(context.chatId && entry.scopeId === context.chatId.trim())
  }
  if (entry.scope === 'workspace') {
    if (!context.workingDir) return false
    return matchWorkspaceScope(entry.scopeId, context.workingDir) !== 'none'
  }
  return false
}

function compareSharedDuplicateCandidates(
  a: LarkMemoryEntry,
  b: LarkMemoryEntry,
  viewerBotId: string,
): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  const aOwn = a.botId === viewerBotId
  const bOwn = b.botId === viewerBotId
  if (aOwn !== bOwn) return aOwn ? -1 : 1
  if (b.lastVerifiedAtMs !== a.lastVerifiedAtMs) return b.lastVerifiedAtMs - a.lastVerifiedAtMs
  if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
  return a.id.localeCompare(b.id)
}

/**
 * Folds duplicate active memories sharing the exact `(scope, scopeId, titleKey)` across
 * own + mutually trusted peer entries, keeping the winner by
 * `pinned DESC > own bot > lastVerifiedAtMs DESC`.
 */
export function foldDuplicateSharedMemories(
  entries: readonly LarkMemoryEntry[],
  viewerBotId: string,
): LarkMemoryEntry[] {
  const winners = new Map<string, LarkMemoryEntry>()
  for (const entry of entries) {
    const key = `${entry.scope}\0${entry.scopeId}\0${normalizeMemoryTitleKey(entry.title)}`
    const existing = winners.get(key)
    if (!existing || compareSharedDuplicateCandidates(entry, existing, viewerBotId) < 0) {
      winners.set(key, entry)
    }
  }
  return Array.from(winners.values())
}

export function rankMemoryEntriesForContext(
  entries: readonly LarkMemoryEntry[],
  context: MemoryRecallContext,
  nowMs = Date.now(),
): LarkMemoryEntry[] {
  const matched = entries.filter((entry) => matchesMemoryContext(entry, context))
  const deduplicated = foldDuplicateSharedMemories(matched, context.botId)
  return deduplicated.sort((a, b) => compareMemoryEntriesByPriority(a, b, nowMs, context))
}

function singleLineExcerpt(raw: string, maxChars: number): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

const ASCII_QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one',
  'our', 'out', 'has', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see', 'two', 'way',
  'who', 'did', 'get', 'let', 'put', 'say', 'she', 'too', 'use', 'add', 'fix', 'run', 'set',
  'try', 'is', 'to', 'in', 'on', 'at', 'of', 'or', 'an', 'do', 'go', 'no', 'ok', 'hi', 'my',
  'we', 'it', 'by', 'as', 'be', 'if', 'so', 'up', 'me', 'he', 'this', 'that', 'with', 'from',
  'have', 'will', 'what', 'when', 'where', 'which', 'there', 'their', 'about', 'would', 'could',
  'should', 'please', 'help', 'check', 'look', 'just', 'like', 'some', 'more', 'also', 'then',
  'than', 'into', 'only', 'make', 'need', 'want', 'know', 'good', 'well', 'here', 'true',
  'false', 'null', 'void', 'http', 'https', 'www', 'com', 'org', 'net', 'src', 'dist', 'mjs',
  'cjs', 'tsx', 'jsx', 'json', 'yaml', 'yml', 'md', 'ts', 'js',
])

const CJK_QUERY_STOP_PHRASES_RE =
  /请问|麻烦|帮我|帮忙|看一下|看下|看看|查一下|查下|问一下|问下|为什么|怎么样|怎么|如何|什么|哪些|哪里|是否|能否|能不能|可以|需要|应该|必须|现在|目前|今天|昨天|明天|已经|还没|没有|不是|还是|或者|以及|关于|针对|进行|处理|问题|情况|东西|时候|如果|因为|所以|但是|然后|就是|一个|一下|一些|这个|那个|这些|那些|我们|你们|他们|自己|大家|觉得|确认|好的|谢谢/g

// Only strip pure modal particles / personal pronouns before bigram slicing so
// high-frequency technical roots (上/下/中/用/会/对/去/要/能/可/看/说/来/为/有/在/不/没)
// stay intact for words like 上下文/会话/对话/上线/下线/用户/应用/调用/复用/性能/可用性/去重/命中/中断/重要.
const CJK_QUERY_STOP_CHARS_RE = /[的了吗呢啊吧呀哦嗯嘛么着啦呗哇哈哪我你他她它]/g

const CJK_QUERY_STOP_BIGRAMS: ReadonlySet<string> = new Set([
  '的是', '的话', '也是', '都是', '还是', '不是', '就是', '是在', '都在', '也在',
  '都有', '也有', '会有', '要有', '能有', '不会', '不能', '不要', '不用', '没有',
  '还没', '可以', '可能', '能够', '需要', '想要', '应该', '必须', '一定', '直接',
  '已经', '正在', '怎么', '如何', '哪里', '哪些', '多少', '什么', '是否', '能否',
  '一下', '一点', '一起', '一直', '一般', '一个', '一些', '非常', '比较', '其实',
  '不过', '虽然', '或者', '而且', '并且', '因为', '所以', '如果', '只要', '只有',
  '为了', '通过', '使用', '按照', '根据', '相关', '主要', '具体', '目前', '现在',
  '最近', '今天', '昨天', '明天', '之前', '之后', '以后', '以前', '这里', '那里',
  '这边', '那边', '这个', '那个', '这些', '那些', '自己', '大家', '有人', '东西',
  '请问', '麻烦', '帮我', '帮忙', '看下', '看看', '查下', '问下', '关于', '针对',
  '进行', '处理', '问题', '情况', '时候', '但是', '然后', '觉得', '确认', '好的',
  '谢谢', '以及',
])

const MEMORY_DF_MIN_CANDIDATES = 4
const MEMORY_DF_SOFT_RATIO = 0.35
const MEMORY_DF_HEAVY_RATIO = 0.6

export interface MemoryQueryTerms {
  readonly asciiTokens: readonly string[]
  readonly asciiTokenRegexes?: ReadonlyMap<string, RegExp>
  readonly cjkBigrams: readonly string[]
  readonly normalizedQuery: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildShortAsciiRegex(tokenLower: string): RegExp {
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(tokenLower)}(?![a-z0-9])`)
}

function matchesAsciiTerm(
  haystackLower: string,
  tokenLower: string,
  precompiled?: RegExp,
): boolean {
  if (!tokenLower) return false
  if (tokenLower.length >= 5) {
    return haystackLower.includes(tokenLower)
  }
  const re = precompiled ?? buildShortAsciiRegex(tokenLower)
  return re.test(haystackLower)
}

/**
 * Extracts normalized ASCII domain tokens (with precompiled short-token regexes)
 * and CJK bigrams from a natural-language user turn for millisecond-level,
 * zero-LLM query-aware memory relevance scoring.
 */
export function extractMemoryQueryTerms(rawQuery?: string): MemoryQueryTerms {
  const sample = (rawQuery ?? '').trim().slice(0, 400)
  if (!sample) {
    return { asciiTokens: [], asciiTokenRegexes: new Map(), cjkBigrams: [], normalizedQuery: '' }
  }
  const normalizedQuery = sample.toLowerCase()

  const asciiSeen = new Set<string>()
  const asciiTokens: string[] = []
  const asciiTokenRegexes = new Map<string, RegExp>()
  const asciiMatches = normalizedQuery.match(/[a-z0-9]{2,32}/g) ?? []
  for (const clean of asciiMatches) {
    if (/^\d{1,2}$/.test(clean)) continue
    if (ASCII_QUERY_STOPWORDS.has(clean)) continue
    if (asciiSeen.has(clean)) continue
    asciiSeen.add(clean)
    asciiTokens.push(clean)
    if (clean.length < 5) {
      asciiTokenRegexes.set(clean, buildShortAsciiRegex(clean))
    }
    if (asciiTokens.length >= 16) break
  }

  const cjkCleaned = sample
    .replace(CJK_QUERY_STOP_PHRASES_RE, ' ')
    .replace(CJK_QUERY_STOP_CHARS_RE, ' ')
  const cjkRuns = cjkCleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  const cjkSeen = new Set<string>()
  const cjkBigrams: string[] = []
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      const gram = run.slice(i, i + 2)
      if (CJK_QUERY_STOP_BIGRAMS.has(gram)) continue
      if (cjkSeen.has(gram)) continue
      cjkSeen.add(gram)
      cjkBigrams.push(gram)
      if (cjkBigrams.length >= 24) break
    }
    if (cjkBigrams.length >= 24) break
  }

  return { asciiTokens, asciiTokenRegexes, cjkBigrams, normalizedQuery }
}

function dfWeightForCount(docFreq: number, totalDocs: number): number {
  if (totalDocs < MEMORY_DF_MIN_CANDIDATES || docFreq <= 2) return 1
  const ratio = docFreq / totalDocs
  if (ratio > MEMORY_DF_HEAVY_RATIO) return 0.25
  if (ratio > MEMORY_DF_SOFT_RATIO) return 0.6
  return 1
}

function computeQueryTermWeights(
  entries: readonly Pick<LarkMemoryEntry, 'title' | 'content' | 'tags'>[],
  terms: MemoryQueryTerms,
): {
  readonly asciiWeights: ReadonlyMap<string, number>
  readonly cjkWeights: ReadonlyMap<string, number>
  readonly tagWeights: ReadonlyMap<string, number>
} {
  const total = entries.length
  const asciiWeights = new Map<string, number>()
  const cjkWeights = new Map<string, number>()
  const tagWeights = new Map<string, number>()
  if (total < MEMORY_DF_MIN_CANDIDATES) {
    return { asciiWeights, cjkWeights, tagWeights }
  }

  const entryLowers = entries.map((e) => ({
    title: e.title.toLowerCase(),
    content: e.content.toLowerCase(),
    tags: new Set(e.tags.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2)),
  }))

  for (const token of terms.asciiTokens) {
    const precompiled = terms.asciiTokenRegexes?.get(token)
    let df = 0
    for (const item of entryLowers) {
      if (
        matchesAsciiTerm(item.title, token, precompiled) ||
        matchesAsciiTerm(item.content, token, precompiled)
      ) {
        df += 1
      }
    }
    asciiWeights.set(token, dfWeightForCount(df, total))
  }

  for (const gram of terms.cjkBigrams) {
    let df = 0
    for (const item of entryLowers) {
      if (item.title.includes(gram) || item.content.includes(gram)) {
        df += 1
      }
    }
    cjkWeights.set(gram, dfWeightForCount(df, total))
  }

  const tagDocCounts = new Map<string, number>()
  for (const item of entryLowers) {
    for (const tag of item.tags) {
      tagDocCounts.set(tag, (tagDocCounts.get(tag) ?? 0) + 1)
    }
  }
  for (const [tag, df] of tagDocCounts) {
    tagWeights.set(tag, dfWeightForCount(df, total))
  }

  return { asciiWeights, cjkWeights, tagWeights }
}

/**
 * Computes a lightweight lexical + tag relevance score for an active memory entry
 * against the user's first-turn message. Short ASCII tokens use identifier-boundary
 * matching (reusing precompiled regexes) to avoid false positives (e.g. `pr` vs `prompt`),
 * while single CJK bigrams score `2.5` on title (`< 4`) so generic 2-char Chinese words
 * cannot falsely trigger Layer 1 expansion without >= 2 distinct CJK hits, a >= 4-char
 * ASCII/identifier hit, or an exact tag / memory-ID hit.
 */
export function scoreMemoryEntryForQuery(
  entry: Pick<LarkMemoryEntry, 'title' | 'content' | 'tags'> & { readonly id?: string },
  terms: MemoryQueryTerms,
  options?: {
    readonly asciiWeights?: ReadonlyMap<string, number>
    readonly cjkWeights?: ReadonlyMap<string, number>
    readonly tagWeights?: ReadonlyMap<string, number>
  },
): number {
  if (!terms.normalizedQuery) return 0

  const titleLower = entry.title.toLowerCase()
  const contentLower = entry.content.toLowerCase()
  let score = 0

  const entryIdLower = entry.id?.trim().toLowerCase()
  if (entryIdLower && entryIdLower.length >= 4 && terms.normalizedQuery.includes(entryIdLower)) {
    score += 6
  }

  if (terms.asciiTokens.length === 0 && terms.cjkBigrams.length === 0) return score

  for (const rawTag of entry.tags) {
    const tag = rawTag.trim().toLowerCase()
    if (tag.length < 2) continue
    const hasCjk = /[\u4e00-\u9fff]/.test(tag)
    const matched = hasCjk
      ? terms.normalizedQuery.includes(tag)
      : matchesAsciiTerm(terms.normalizedQuery, tag, terms.asciiTokenRegexes?.get(tag))
    if (matched) {
      const weight = options?.tagWeights?.get(tag) ?? 1
      score += 5 * weight
    }
  }

  for (const token of terms.asciiTokens) {
    const precompiled = terms.asciiTokenRegexes?.get(token)
    const weight = options?.asciiWeights?.get(token) ?? 1
    const titleWeight = token.length >= 4 ? 4 : 2.5
    const contentWeight = token.length >= 4 ? 2 : 1.5
    if (matchesAsciiTerm(titleLower, token, precompiled)) {
      score += titleWeight * weight
    } else if (matchesAsciiTerm(contentLower, token, precompiled)) {
      score += contentWeight * weight
    }
  }

  for (const gram of terms.cjkBigrams) {
    const weight = options?.cjkWeights?.get(gram) ?? 1
    if (titleLower.includes(gram)) {
      score += 2.5 * weight
    } else if (contentLower.includes(gram)) {
      score += 1.5 * weight
    }
  }

  return score
}

/**
 * Selects top query-relevant memories above `minScore` from an already scope-filtered
 * and priority-ranked candidate list, applying corpus DF damping so ubiquitous brand/domain
 * words never drown out specific technical terms, and preserving priority order on score ties.
 */
export function selectQueryMatchedMemories(
  entries: readonly LarkMemoryEntry[],
  queryText?: string,
  options: { readonly limit?: number; readonly minScore?: number } = {},
): LarkMemoryEntry[] {
  const limit = Math.max(0, options.limit ?? MEMORY_LAYER1_MAX_EXPANDED)
  if (limit === 0 || entries.length === 0) return []
  const terms = extractMemoryQueryTerms(queryText)
  if (terms.asciiTokens.length === 0 && terms.cjkBigrams.length === 0) return []

  const dfWeights = computeQueryTermWeights(entries, terms)
  const minScore = options.minScore ?? MEMORY_LAYER1_MIN_QUERY_SCORE
  const scored: Array<{ readonly entry: LarkMemoryEntry; readonly score: number; readonly rank: number }> = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const score = scoreMemoryEntryForQuery(entry, terms, dfWeights)
    if (score >= minScore) {
      scored.push({ entry, score, rank: i })
    }
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.rank - b.rank))
  return scored.slice(0, limit).map((item) => item.entry)
}

export interface MemoryReminderResult {
  readonly reminder: string
  readonly includedEntryIds: readonly string[]
  readonly expandedEntryIds: readonly string[]
}

function formatMemoryIndexLine(entry: LarkMemoryEntry): string {
  const pinMark = entry.pinned ? '[置顶]' : ''
  return `- [${entry.id}]${pinMark} ${entry.type}: ${entry.title}`
}

function formatMemoryExpandedLine(entry: LarkMemoryEntry): string {
  const pinMark = entry.pinned ? '[置顶]' : ''
  const excerpt = singleLineExcerpt(entry.content, MEMORY_LAYER1_EXPANDED_EXCERPT_CHARS)
  return `- [${entry.id}]${pinMark} ${entry.type}: ${entry.title} — ${excerpt}`
}

/**
 * Progressive Disclosure Layer 1:
 * Synthesizes a compact `<memory>` block for the first turn of a session:
 * - Default: Title-Only index + `MEMORY.md` file pointer (full CLI syntax lives in the `workmate` skill).
 * - Query-Aware: Expands top query-relevant entries inline (up to `maxExpanded`) without starving
 *   high-priority title anchors, keeping total size strictly budgeted.
 */
const MULTI_TEAM_MEMORY_SCOPE_HINT =
  '作用域提示：当前群由协作小队托管，沉淀本小队/项目专属纪律或约定请优先写入 `--scope chat` 或 `--scope workspace`，避免写入 `--scope bot` 导致跨小队串味。'

export function composeMemoryReminder(input: {
  readonly botId: string
  readonly entries: readonly LarkMemoryEntry[]
  readonly totalActiveCount?: number
  readonly queryText?: string
  readonly markdownPath?: string
  readonly maxEntries?: number
  readonly maxChars?: number
  readonly maxExpanded?: number
  readonly inMultiTeamContext?: boolean
}): MemoryReminderResult | undefined {
  const maxEntries = Math.max(1, input.maxEntries ?? MEMORY_LAYER1_MAX_ENTRIES)
  const maxChars = Math.max(320, input.maxChars ?? MEMORY_LAYER1_MAX_CHARS)
  const maxExpanded = Math.max(0, input.maxExpanded ?? MEMORY_LAYER1_MAX_EXPANDED)
  const totalActive = input.totalActiveCount ?? input.entries.length
  const cleanFilePath = input.markdownPath?.trim()
  const fileAttr = cleanFilePath ? ` file="${escapeXmlAttr(cleanFilePath)}"` : ''
  const header = `<memory bot_id="${escapeXmlAttr(input.botId)}" active="${totalActive}"${fileAttr}>`
  const multiTeamHint = input.inMultiTeamContext ? MULTI_TEAM_MEMORY_SCOPE_HINT : ''

  if (input.entries.length === 0) {
    const emptyBlock = [
      header,
      '尚无长期记忆；收到明确纠偏、长期偏好或关键隐性决策时用 `workmate memory upsert` 沉淀（参数见 `workmate` 技能）。',
      ...(multiTeamHint ? [multiTeamHint] : []),
      '</memory>',
    ].join('\n')
    return { reminder: emptyBlock, includedEntryIds: [], expandedEntryIds: [] }
  }

  const expandedCandidates = selectQueryMatchedMemories(input.entries, input.queryText, {
    limit: Math.min(maxExpanded, maxEntries),
  })
  const expandedCandidateIds = new Set(expandedCandidates.map((e) => e.id))
  const indexCandidates = input.entries.filter((e) => !expandedCandidateIds.has(e.id))

  const detailHint = cleanFilePath
    ? '用 `workmate memory get <id>` 或读上表文件查全文'
    : '用 `workmate memory get <id>` 查全文'
  const indexOnlyLead = `长期记忆索引（遇相关话题${detailHint}；执行代码操作前以仓库现状为准，读写见 \`workmate\` 技能）：`
  const expandedLead = '相关记忆（命中当前话题，执行代码操作前仍以仓库现状为准）：'
  const remainingLead = `其余记忆目录（遇相关话题${detailHint}；读写见 \`workmate\` 技能）：`
  const allExpandedFooter = `（${detailHint}；读写见 \`workmate\` 技能）`

  const hasExpandedCandidates = expandedCandidates.length > 0
  const hasIndexCandidates = indexCandidates.length > 0
  const worstCaseOmittedLine =
    totalActive > 0 ? `（另有 ${totalActive} 条，按需 \`workmate memory search\` 查询）` : ''
  const leadOverhead = hasExpandedCandidates
    ? Math.max(
        indexOnlyLead.length + 1,
        expandedLead.length +
          1 +
          (hasIndexCandidates ? remainingLead.length + 1 : allExpandedFooter.length + 1),
      )
    : indexOnlyLead.length + 1
  const exactOverhead =
    header.length +
    1 +
    leadOverhead +
    (worstCaseOmittedLine ? worstCaseOmittedLine.length + 1 : 0) +
    (multiTeamHint ? multiTeamHint.length + 1 : 0) +
    '</memory>'.length
  let remainingChars = Math.max(0, maxChars - exactOverhead)

  // Reserve a modest floor for high-priority title anchors so expanded hits never crowd out
  // pinned / feedback rules when other entries exist.
  const indexReserveChars = hasExpandedCandidates && hasIndexCandidates
    ? Math.min(360, Math.floor(remainingChars * 0.35))
    : 0
  let expandedBudget = Math.max(0, remainingChars - indexReserveChars)

  const expandedLines: string[] = []
  const expandedEntryIds: string[] = []
  const demotedToIndex: LarkMemoryEntry[] = []

  for (const entry of expandedCandidates) {
    const line = formatMemoryExpandedLine(entry)
    if (line.length + 1 <= expandedBudget) {
      expandedLines.push(line)
      expandedEntryIds.push(entry.id)
      expandedBudget -= line.length + 1
      remainingChars -= line.length + 1
    } else {
      demotedToIndex.push(entry)
    }
  }

  // Keep pinned anchors strictly ahead of unpinned demoted entries so demotion never crowds out pinned items.
  const pinnedDemoted = demotedToIndex.filter((e) => e.pinned)
  const unpinnedDemoted = demotedToIndex.filter((e) => !e.pinned)
  const pinnedIndex = indexCandidates.filter((e) => e.pinned)
  const unpinnedIndex = indexCandidates.filter((e) => !e.pinned)
  const indexPool = [...pinnedDemoted, ...pinnedIndex, ...unpinnedDemoted, ...unpinnedIndex]
  const indexLines: string[] = []
  const indexEntryIds: string[] = []
  const maxIndexSlots = Math.max(0, maxEntries - expandedEntryIds.length)

  for (const entry of indexPool.slice(0, maxIndexSlots)) {
    const line = formatMemoryIndexLine(entry)
    const hasAnyEntry = expandedLines.length > 0 || indexLines.length > 0
    if (line.length + 1 > remainingChars && hasAnyEntry) break
    indexLines.push(line)
    indexEntryIds.push(entry.id)
    remainingChars -= line.length + 1
  }

  const includedEntryIds = [...expandedEntryIds, ...indexEntryIds]
  const omittedCount = Math.max(0, totalActive - includedEntryIds.length)
  const omittedLine =
    omittedCount > 0 ? `（另有 ${omittedCount} 条，按需 \`workmate memory search\` 查询）` : ''

  const bodyLines: string[] = [header]
  if (expandedLines.length > 0) {
    bodyLines.push(expandedLead, ...expandedLines)
    if (indexLines.length > 0) {
      bodyLines.push(remainingLead, ...indexLines)
    } else {
      bodyLines.push(allExpandedFooter)
    }
  } else {
    bodyLines.push(indexOnlyLead, ...indexLines)
  }
  if (omittedLine) {
    bodyLines.push(omittedLine)
  }
  if (multiTeamHint) {
    bodyLines.push(multiTeamHint)
  }
  bodyLines.push('</memory>')

  return {
    reminder: bodyLines.join('\n'),
    includedEntryIds,
    expandedEntryIds,
  }
}

/**
 * Generates a human-auditable, strictly budgeted Markdown projection (`MEMORY.md`)
 * under `$WORKMATE_HOME/workmate/memory/<botId>/MEMORY.md`. SQLite remains the single
 * source of truth; this file is atomically regenerated after memory mutations.
 */
export function renderMemoryMarkdownProjection(input: {
  readonly botId: string
  readonly botName?: string
  readonly entries: readonly LarkMemoryEntry[]
  readonly botNamesById?: ReadonlyMap<string, string>
  readonly totalActiveCount?: number
  readonly generatedAtMs?: number
}): string {
  const nowMs = input.generatedAtMs ?? Date.now()
  // Never project another bot's private `scope='bot'` entries into this bot's MEMORY.md mirror.
  const eligible = input.entries.filter(
    (e) => e.status === 'active' && (e.botId === input.botId || e.scope !== 'bot'),
  )
  const active = foldDuplicateSharedMemories(eligible, input.botId).sort((a, b) =>
    compareMemoryEntriesByPriority(a, b, nowMs),
  )
  const totalActive = Math.max(active.length, input.totalActiveCount ?? active.length)

  const updatedIso = formatMemoryDateIso(nowMs)
  const headerName = input.botName?.trim() ? `${input.botName.trim()} (${input.botId})` : input.botId
  const lines: string[] = [
    `# Memory — ${headerName}`,
    '',
    `> 自动生成的精简索引镜像（真相源位于 SQLite \`memory_entries\` 表，查单条全文请用 \`workmate memory get <id>\`）。更新时间：${updatedIso} · 有效记忆：${totalActive} 条。`,
    '',
  ]

  if (totalActive === 0) {
    lines.push('（暂无有效长期记忆。可通过 `workmate memory upsert` 或 Dreaming 自动整理写入。）', '')
    return lines.join('\n')
  }

  const orderedTypes: readonly LarkMemoryType[] = ['feedback', 'user', 'project', 'reference']
  let charCount = lines.join('\n').length
  let truncatedCount = Math.max(0, totalActive - active.length)

  const formatProjectionRow = (entry: LarkMemoryEntry, includeTypeLabel: boolean): string => {
    const pinMark = entry.pinned ? ' [置顶]' : ''
    const sharedMark =
      entry.botId !== input.botId
        ? ` [共享 · 来自${input.botNamesById?.get(entry.botId)?.trim() || entry.botId}]`
        : ''
    const typePart = includeTypeLabel ? ` · ${MEMORY_TYPE_LABELS[entry.type]}` : ''
    const scopeDesc =
      entry.scope === 'bot'
        ? '全局'
        : `${MEMORY_SCOPE_LABELS[entry.scope]}:${entry.scopeId}`
    const dateStr = formatMemoryDateIso(entry.lastVerifiedAtMs)
    const recallPart = entry.recallCount > 0 ? ` · 召回 ${entry.recallCount}` : ''
    const tagsSuffix = entry.tags.length > 0 ? ` · #${entry.tags.slice(0, 4).join(' #')}` : ''
    const hook = singleLineExcerpt(entry.content, MEMORY_MARKDOWN_HOOK_CHARS)
    return `- **${entry.title}** (\`${entry.id}\`${pinMark}${sharedMark}${typePart} · ${scopeDesc} · ${dateStr}${recallPart}${tagsSuffix}) — ${hook}`
  }

  const appendSection = (heading: string, group: readonly LarkMemoryEntry[], includeTypeLabel: boolean): void => {
    if (group.length === 0) return
    if (lines.length + 3 >= MEMORY_MARKDOWN_MAX_LINES || charCount + heading.length > MEMORY_MARKDOWN_MAX_CHARS) {
      truncatedCount += group.length
      return
    }
    lines.push(heading, '')
    charCount += heading.length + 2

    for (const entry of group) {
      const row = formatProjectionRow(entry, includeTypeLabel)
      if (
        lines.length + 3 >= MEMORY_MARKDOWN_MAX_LINES ||
        charCount + row.length + 1 > MEMORY_MARKDOWN_MAX_CHARS
      ) {
        truncatedCount += 1
        continue
      }
      lines.push(row)
      charCount += row.length + 1
    }
    lines.push('')
  }

  // Render all pinned entries first across all categories so trailing project/reference
  // pinned memories are never silently truncated behind high-volume feedback sections.
  const pinnedEntries = active.filter((e) => e.pinned)
  if (pinnedEntries.length > 0) {
    appendSection(`## 核心置顶 (\`pinned\` · ${pinnedEntries.length})`, pinnedEntries, true)
  }

  const regularEntries = active.filter((e) => !e.pinned)
  for (const type of orderedTypes) {
    const group = regularEntries.filter((e) => e.type === type)
    appendSection(`## ${MEMORY_TYPE_LABELS[type]} (\`${type}\` · ${group.length})`, group, false)
  }

  if (truncatedCount > 0) {
    lines.push(
      `> 还有 ${truncatedCount} 条记忆因展示预算截断，完整内容请使用 \`workmate memory list --bot ${input.botId}\` 查询。`,
      '',
    )
  }

  return lines.join('\n')
}

const DREAM_WRITE_FAILURE_PATTERNS: readonly RegExp[] = [
  /未暴露可写.{0,12}(?:memory|记忆)/i,
  /无法写入.{0,12}(?:memory|记忆)/i,
  /记忆写入.{0,8}(?:未完成|失败)/i,
  /没有.{0,12}(?:memory|记忆).{0,8}(?:工具|接口|权限)/i,
  /(?:workmate|lark-bridge)\s*:\s*command not found/i,
  /memory\s+(?:write|api|cli)\s+(?:failed|unavailable)/i,
]

/**
 * Detects explicit runtime/tooling failure messages when a Dreaming pass produced zero
 * Memory mutations, preventing false-positive `succeeded` status & watermark advancement.
 */
export function detectDreamingMemoryWriteFailure(replyText: string): string | undefined {
  const clean = replyText.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  for (const pattern of DREAM_WRITE_FAILURE_PATTERNS) {
    if (pattern.test(clean)) {
      return clean.slice(0, 160)
    }
  }
  return undefined
}
