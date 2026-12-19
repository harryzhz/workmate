import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWritePrivateFile } from './atomic-fs.js'
import {
  composeMemoryReminder,
  findSimilarMemoryPairs,
  foldDuplicateSharedMemories,
  rankMemoryEntriesForContext,
  renderMemoryMarkdownProjection,
  type LarkMemoryEntry,
  type LarkMemoryMutationStats,
  type MemoryRecallContext,
} from '@workmate/channel-lark'
import {
  listTrustedPeerBotIdsForEntry,
  resolveTrustedMemoryScopes,
} from './memory-trust.js'
import type {
  MemoryFacets,
  MemoryPageResult,
  MemoryQueryOptions,
  MemorySupersedeManyOutcome,
  MemorySupersedeOutcome,
  MemoryUpdateInput,
  MemoryUpsertInput,
  MemoryUpsertOutcome,
} from './storage/memory-repo.js'
import type { LarkBridgeStore } from './store.js'

/** Upper bound on active search hits credited with `recall_count` per first-page query. */
export const MAX_SEARCH_RECALL_RECORD_COUNT = 3
const MAX_SEMANTIC_EDGE_INPUT_ENTRIES = 250
const DEFAULT_SEMANTIC_EDGE_MIN_SCORE = 0.24
const DEFAULT_SEMANTIC_EDGE_MAX_PER_NODE = 2

export interface MemorySemanticEdgeDto {
  readonly source: string
  readonly target: string
  readonly weight: number
  readonly sharedTerms: readonly string[]
  readonly reason: string
}

interface MutableStats {
  created: number
  updated: number
  superseded: number
  archived: number
  verified: number
}

export interface MemoryMutationTracker {
  snapshot(): LarkMemoryMutationStats
  totalMutations(): number
  dispose(): void
}

/**
 * Runtime-agnostic Memory service:
 * - Single source of truth in SQLite (`memory_entries` + FTS5 trigram index)
 * - Strict `(botId, scope, scopeId)` 3-tuple mutual-trust sharing across local team peers
 * - Atomic human-auditable Markdown mirror at `<dataDir>/memory/<botId>/MEMORY.md`
 * - Progressive disclosure Layer 1 context injection + recall telemetry
 * - Scoped mutation trackers for honest Dreaming consolidation accounting
 */
export class MemoryService {
  private readonly trackersByBot = new Map<string, Set<MutableStats>>()

  constructor(
    private readonly dataDir: string,
    private readonly store: LarkBridgeStore,
  ) {}

  memoryMarkdownPath(botId: string): string {
    const safeBotId = botId.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'default'
    return join(this.dataDir, 'memory', safeBotId, 'MEMORY.md')
  }

  ensureMarkdownMirror(botId: string, nowMs = Date.now()): string {
    const filePath = this.memoryMarkdownPath(botId)
    const bot = this.store.getBot(botId)
    const trustedPeerScopes = resolveTrustedMemoryScopes(this.store, botId)
    const rawActive = this.store.listAllActiveMemoryForBot(botId, undefined, trustedPeerScopes)
    const activeEntries = foldDuplicateSharedMemories(rawActive, botId)
    const botNamesById = new Map(this.store.listBots().map((b) => [b.id, b.name]))
    const markdown = renderMemoryMarkdownProjection({
      botId,
      ...(bot?.name ? { botName: bot.name } : {}),
      entries: activeEntries,
      botNamesById,
      totalActiveCount: activeEntries.length,
      generatedAtMs: nowMs,
    })
    atomicWritePrivateFile(filePath, markdown)
    return filePath
  }

  beginMutationTracker(botId: string): MemoryMutationTracker {
    const stats: MutableStats = { created: 0, updated: 0, superseded: 0, archived: 0, verified: 0 }
    let set = this.trackersByBot.get(botId)
    if (!set) {
      set = new Set()
      this.trackersByBot.set(botId, set)
    }
    set.add(stats)
    return {
      snapshot: () => ({
        created: stats.created,
        updated: stats.updated,
        superseded: stats.superseded,
        archived: stats.archived,
        ...(stats.verified > 0 ? { verified: stats.verified } : {}),
      }),
      totalMutations: () => stats.created + stats.updated + stats.superseded + stats.archived,
      dispose: () => {
        const cur = this.trackersByBot.get(botId)
        if (!cur) return
        cur.delete(stats)
        if (cur.size === 0) this.trackersByBot.delete(botId)
      },
    }
  }

  countActiveForBot(botId: string): number {
    return this.store.countActiveMemoryForBot(botId)
  }

  countActiveByBot(): Map<string, number> {
    return this.store.countActiveMemoryByBot()
  }

  listPage(
    options: MemoryQueryOptions & { readonly includeTrustedPeers?: boolean } = {},
    telemetry: { readonly recordRecall?: boolean; readonly nowMs?: number } = {},
  ): MemoryPageResult {
    const effectiveOptions = this.attachTrustedPeerScopes(options)
    const page = this.store.listMemoryEntriesPage(effectiveOptions)
    if (
      telemetry.recordRecall &&
      options.query?.trim() &&
      (options.offset ?? 0) === 0 &&
      page.entries.length > 0
    ) {
      const topActiveIds = page.entries
        .filter((e) => e.status === 'active')
        .slice(0, MAX_SEARCH_RECALL_RECORD_COUNT)
        .map((e) => e.id)
      if (topActiveIds.length > 0) {
        this.store.recordMemoryRecalls(topActiveIds, telemetry.nowMs ?? Date.now())
      }
    }
    return page
  }

  list(
    options: MemoryQueryOptions & { readonly includeTrustedPeers?: boolean } = {},
    telemetry: { readonly recordRecall?: boolean; readonly nowMs?: number } = {},
  ): LarkMemoryEntry[] {
    return [...this.listPage(options, telemetry).entries]
  }

  listAllActive(
    botId: string,
    maxRows?: number,
    options: { readonly includeTrustedPeers?: boolean } = {},
  ): LarkMemoryEntry[] {
    const trustedPeerScopes =
      options.includeTrustedPeers === false
        ? undefined
        : resolveTrustedMemoryScopes(this.store, botId)
    return this.store.listAllActiveMemoryForBot(botId, maxRows, trustedPeerScopes)
  }

  getFacets(botId?: string, topTagLimit?: number): MemoryFacets {
    const cleanBotId = botId?.trim() || undefined
    const trustedPeerScopes = cleanBotId
      ? resolveTrustedMemoryScopes(this.store, cleanBotId)
      : undefined
    return this.store.getMemoryFacets(cleanBotId, topTagLimit, trustedPeerScopes)
  }

  /**
   * Computes authoritative TF-IDF semantic edges on the backend via `@workmate/channel-lark`
   * so UI graph visualization never duplicates lexical NLP / TF-IDF scoring on the client.
   */
  computeSemanticEdges(
    entries: readonly LarkMemoryEntry[],
    options: {
      readonly minScore?: number
      readonly maxPerNode?: number
      readonly limit?: number
    } = {},
  ): MemorySemanticEdgeDto[] {
    const scoped = entries.slice(0, MAX_SEMANTIC_EDGE_INPUT_ENTRIES)
    if (scoped.length < 2) return []

    const minScore = options.minScore ?? DEFAULT_SEMANTIC_EDGE_MIN_SCORE
    const maxPerNode = Math.max(1, options.maxPerNode ?? DEFAULT_SEMANTIC_EDGE_MAX_PER_NODE)
    const maxPairs = options.limit ?? Math.min(400, Math.max(24, scoped.length * 3))
    const pairs = findSimilarMemoryPairs(scoped, { limit: maxPairs, minScore })
    if (pairs.length === 0) return []

    const degree = new Map<string, number>()
    const result: MemorySemanticEdgeDto[] = []
    for (const pair of pairs) {
      if (pair.a.supersededBy === pair.b.id || pair.b.supersededBy === pair.a.id) continue
      const degA = degree.get(pair.a.id) ?? 0
      const degB = degree.get(pair.b.id) ?? 0
      if (degA >= maxPerNode || degB >= maxPerNode) continue
      degree.set(pair.a.id, degA + 1)
      degree.set(pair.b.id, degB + 1)
      const sharedTerms = pair.sharedTerms.slice(0, 4)
      result.push({
        source: pair.a.id,
        target: pair.b.id,
        weight: pair.score,
        sharedTerms,
        reason: sharedTerms.length > 0 ? `语义相近 · ${sharedTerms.slice(0, 3).join(' / ')}` : '语义相近',
      })
    }
    return result
  }

  listPredecessors(entryId: string): LarkMemoryEntry[] {
    return this.store.listMemoryPredecessors(entryId)
  }

  get(id: string, options: { readonly recordRecall?: boolean } = {}): LarkMemoryEntry | undefined {
    const entry = this.store.getMemoryEntry(id)
    if (entry && options.recordRecall !== false && entry.status === 'active') {
      this.store.recordMemoryRecalls([entry.id])
      return this.store.getMemoryEntry(id) ?? entry
    }
    return entry
  }

  getMany(
    ids: readonly string[],
    options: { readonly recordRecall?: boolean } = {},
  ): {
    readonly entries: readonly LarkMemoryEntry[]
    readonly missingIds: readonly string[]
  } {
    const initial = this.store.getMemoryEntries(ids)
    if (options.recordRecall !== false && initial.entries.length > 0) {
      const activeIds = initial.entries.filter((e) => e.status === 'active').map((e) => e.id)
      if (activeIds.length > 0) {
        this.store.recordMemoryRecalls(activeIds)
        return this.store.getMemoryEntries(ids)
      }
    }
    return initial
  }

  upsert(
    input: MemoryUpsertInput & { readonly callerBotId?: string },
    nowMs = Date.now(),
  ): MemoryUpsertOutcome {
    const callerBotId = input.callerBotId?.trim() || input.botId.trim()
    const trustedPeerScopes =
      input.trustedPeerScopes ??
      (callerBotId ? resolveTrustedMemoryScopes(this.store, callerBotId) : undefined)
    const before = input.id ? this.store.getMemoryEntry(input.id) : undefined
    const outcome = this.store.upsertMemoryEntry(
      {
        ...input,
        ...(trustedPeerScopes && trustedPeerScopes.length > 0 ? { trustedPeerScopes } : {}),
      },
      nowMs,
    )
    const trackerBotId = callerBotId || outcome.entry.botId
    this.recordMutation(trackerBotId, outcome.action)
    if (outcome.supersededEntry) {
      this.recordMutation(trackerBotId, 'superseded')
    }
    this.syncAffectedMirrorsBestEffort(
      [before, outcome.entry, outcome.supersededEntry],
      [callerBotId],
      nowMs,
    )
    return outcome
  }

  update(
    id: string,
    patch: MemoryUpdateInput,
    nowMs = Date.now(),
    options: { readonly callerBotId?: string } = {},
  ): LarkMemoryEntry | undefined {
    const before = this.store.getMemoryEntry(id)
    const updated = this.store.updateMemoryEntry(id, patch, nowMs)
    if (!updated) return undefined
    const trackerBotId = options.callerBotId?.trim() || updated.botId
    this.recordMutation(trackerBotId, 'updated')
    this.syncAffectedMirrorsBestEffort([before, updated], [options.callerBotId], nowMs)
    return updated
  }

  supersede(
    oldId: string,
    input: {
      readonly reason: string
      readonly intoId?: string
      readonly replacement?: Omit<MemoryUpsertInput, 'botId' | 'supersedesId' | 'supersedeReason'>
      readonly callerBotId?: string
    },
    nowMs = Date.now(),
  ): MemorySupersedeOutcome | undefined {
    const before = this.store.getMemoryEntry(oldId)
    const callerBotId = input.callerBotId?.trim() || undefined
    const trustedPeerScopes = callerBotId
      ? resolveTrustedMemoryScopes(this.store, callerBotId)
      : undefined
    const outcome = this.store.supersedeMemoryEntry(
      oldId,
      {
        ...input,
        ...(callerBotId ? { callerBotId } : {}),
        ...(trustedPeerScopes && trustedPeerScopes.length > 0 ? { trustedPeerScopes } : {}),
      },
      nowMs,
    )
    if (!outcome) return undefined
    const trackerBotId = callerBotId || outcome.oldEntry.botId
    this.recordMutation(trackerBotId, 'superseded')
    if (outcome.replacementEntry && !input.intoId) {
      this.recordMutation(trackerBotId, 'created')
    }
    this.syncAffectedMirrorsBestEffort(
      [before, outcome.oldEntry, outcome.replacementEntry],
      [callerBotId],
      nowMs,
    )
    return outcome
  }

  supersedeMany(
    oldIds: readonly string[],
    input: {
      readonly reason: string
      readonly intoId?: string
      readonly replacement?: Omit<MemoryUpsertInput, 'botId' | 'supersedesId' | 'supersedeReason'>
      readonly callerBotId?: string
    },
    nowMs = Date.now(),
  ): MemorySupersedeManyOutcome {
    const beforeEntries = oldIds.map((id) => this.store.getMemoryEntry(id))
    const callerBotId = input.callerBotId?.trim() || undefined
    const trustedPeerScopes = callerBotId
      ? resolveTrustedMemoryScopes(this.store, callerBotId)
      : undefined
    const outcome = this.store.supersedeMemoryEntries(
      oldIds,
      {
        ...input,
        ...(callerBotId ? { callerBotId } : {}),
        ...(trustedPeerScopes && trustedPeerScopes.length > 0 ? { trustedPeerScopes } : {}),
      },
      nowMs,
    )
    const trackerBotId = callerBotId || outcome.oldEntries[0]?.botId
    if (trackerBotId) {
      this.recordMutationCount(trackerBotId, 'superseded', outcome.oldEntries.length)
      if (outcome.targetMode === 'created' && outcome.replacementEntry) {
        this.recordMutation(trackerBotId, 'created')
      }
    }
    this.syncAffectedMirrorsBestEffort(
      [...beforeEntries, ...outcome.oldEntries, outcome.replacementEntry],
      [callerBotId],
      nowMs,
    )
    return outcome
  }

  pruneHistorical(retentionDays = 90, nowMs = Date.now()): number {
    return this.store.pruneHistoricalMemories(retentionDays, nowMs)
  }

  optimizeFts(): void {
    this.store.optimizeMemoryFts()
  }

  archive(
    id: string,
    reason?: string,
    nowMs = Date.now(),
    options: { readonly callerBotId?: string } = {},
  ): LarkMemoryEntry | undefined {
    const before = this.store.getMemoryEntry(id)
    const archived = this.store.archiveMemoryEntry(id, reason, nowMs)
    if (!archived) return undefined
    const trackerBotId = options.callerBotId?.trim() || archived.botId
    this.recordMutation(trackerBotId, 'archived')
    this.syncAffectedMirrorsBestEffort([before, archived], [options.callerBotId], nowMs)
    return archived
  }

  deleteHard(
    id: string,
    nowMs = Date.now(),
    options: { readonly callerBotId?: string } = {},
  ): LarkMemoryEntry | undefined {
    const deleted = this.store.deleteMemoryEntryHard(id)
    if (!deleted) return undefined
    const trackerBotId = options.callerBotId?.trim() || deleted.botId
    this.recordMutation(trackerBotId, 'archived')
    this.syncAffectedMirrorsBestEffort([deleted], [options.callerBotId], nowMs)
    return deleted
  }

  /**
   * Refreshes `lastVerifiedAtMs` for active entries confirmed accurate against code/reality
   * without mutating content or inflating `updated` counts.
   */
  verify(
    ids: readonly string[],
    options: { readonly botId?: string; readonly callerBotId?: string } = {},
    nowMs = Date.now(),
  ): {
    readonly verifiedIds: readonly string[]
    readonly missingIds: readonly string[]
    readonly verifiedAtMs: number
  } {
    const scopeBotId = options.callerBotId?.trim() || options.botId?.trim() || undefined
    const trustedPeerScopes = scopeBotId
      ? resolveTrustedMemoryScopes(this.store, scopeBotId)
      : undefined
    const result = this.store.verifyMemoryEntries(
      ids,
      {
        ...(options.botId ? { botId: options.botId } : {}),
        ...(trustedPeerScopes && trustedPeerScopes.length > 0 ? { trustedPeerScopes } : {}),
      },
      nowMs,
    )
    if (result.verifiedIds.length > 0) {
      if (scopeBotId) {
        this.recordMutationCount(scopeBotId, 'verified', result.verifiedIds.length)
      } else {
        for (const bid of result.touchedBotIds) {
          const countForBot =
            result.touchedBotIds.length === 1
              ? result.verifiedIds.length
              : result.verifiedIds.filter(
                  (id) => this.store.getMemoryEntry(id)?.botId === bid,
                ).length
          this.recordMutationCount(bid, 'verified', countForBot)
        }
      }
      const verifiedEntries = result.verifiedIds
        .map((id) => this.store.getMemoryEntry(id))
        .filter((e): e is LarkMemoryEntry => Boolean(e))
      this.syncAffectedMirrorsBestEffort(
        verifiedEntries,
        [scopeBotId, ...result.touchedBotIds],
        nowMs,
      )
    }
    return {
      verifiedIds: result.verifiedIds,
      missingIds: result.missingIds,
      verifiedAtMs: nowMs,
    }
  }

  /**
   * Builds Layer 1 progressive disclosure `<memory>` reminder for a new session:
   * - Includes own + mutually trusted peer `(botId, scope, scopeId)` memories with title folding.
   * - Surfaces a compact Title-Only index plus the atomic `MEMORY.md` file path.
   * - Expands top query-matched entries inline when `options.queryText` hits active memories.
   * - Records genuine recalls only for query-expanded entries (avoiding passive index inflation).
   */
  composeFirstTurnReminder(
    context: MemoryRecallContext,
    options: {
      readonly includeWhenEmpty?: boolean
      readonly queryText?: string
      readonly nowMs?: number
      readonly inMultiTeamContext?: boolean
    } = {},
  ): string | undefined {
    const nowMs = options.nowMs ?? Date.now()
    const trustedPeerScopes =
      context.trustedPeerScopes ?? resolveTrustedMemoryScopes(this.store, context.botId)
    const enrichedContext: MemoryRecallContext =
      trustedPeerScopes.length > 0 ? { ...context, trustedPeerScopes } : context
    const scopedActive = this.store.listActiveMemoryForContext(enrichedContext)
    const ranked = rankMemoryEntriesForContext(scopedActive, enrichedContext, nowMs)
    if (ranked.length === 0 && !options.includeWhenEmpty) {
      return undefined
    }
    const markdownPath = this.memoryMarkdownPath(context.botId)
    if (ranked.length > 0 && !existsSync(markdownPath)) {
      this.syncMirrorBestEffort(context.botId, nowMs)
    }
    const composed = composeMemoryReminder({
      botId: context.botId,
      entries: ranked,
      totalActiveCount: ranked.length,
      ...(options.queryText ? { queryText: options.queryText } : {}),
      markdownPath,
      ...(options.inMultiTeamContext ? { inMultiTeamContext: true } : {}),
    })
    if (!composed) return undefined
    if (composed.expandedEntryIds.length > 0) {
      this.store.recordMemoryRecalls(composed.expandedEntryIds, nowMs)
    }
    return composed.reminder
  }

  private attachTrustedPeerScopes(
    options: MemoryQueryOptions & { readonly includeTrustedPeers?: boolean },
  ): MemoryQueryOptions {
    const cleanBotId = options.botId?.trim()
    if (!cleanBotId || options.includeTrustedPeers === false || options.trustedPeerScopes) {
      return options
    }
    const trustedPeerScopes = resolveTrustedMemoryScopes(this.store, cleanBotId)
    return trustedPeerScopes.length > 0 ? { ...options, trustedPeerScopes } : options
  }

  private recordMutation(botId: string, kind: keyof MutableStats): void {
    this.recordMutationCount(botId, kind, 1)
  }

  private recordMutationCount(botId: string, kind: keyof MutableStats, delta: number): void {
    if (delta <= 0) return
    const trackers = this.trackersByBot.get(botId)
    if (!trackers) return
    for (const t of trackers) {
      t[kind] += delta
    }
  }

  private syncAffectedMirrorsBestEffort(
    entries: readonly (LarkMemoryEntry | undefined)[],
    extraBotIds: readonly (string | undefined)[],
    nowMs: number,
  ): void {
    const botIds = new Set<string>()
    for (const extra of extraBotIds) {
      const clean = extra?.trim()
      if (clean) botIds.add(clean)
    }
    for (const entry of entries) {
      if (!entry) continue
      botIds.add(entry.botId)
      if (entry.scope !== 'bot') {
        for (const peerId of listTrustedPeerBotIdsForEntry(this.store, entry)) {
          botIds.add(peerId)
        }
      }
    }
    for (const bid of botIds) {
      this.syncMirrorBestEffort(bid, nowMs)
    }
  }

  private syncMirrorBestEffort(botId: string, nowMs: number): void {
    try {
      this.ensureMarkdownMirror(botId, nowMs)
    } catch {
      // SQLite transaction already succeeded; markdown mirror is derived best-effort.
    }
  }
}
