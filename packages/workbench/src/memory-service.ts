import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  composeMemoryReminder,
  rankMemoryEntriesForContext,
  renderMemoryMarkdownProjection,
  type LarkMemoryEntry,
  type LarkMemoryMutationStats,
  type MemoryRecallContext,
} from '@workmate/channel-lark'
import type {
  MemoryFacets,
  MemoryPageResult,
  MemoryQueryOptions,
  MemorySupersedeOutcome,
  MemoryUpdateInput,
  MemoryUpsertInput,
  MemoryUpsertOutcome,
} from './storage/memory-repo.js'
import type { LarkBridgeStore } from './store.js'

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

function atomicWritePrivate(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmpPath, 0o600)
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
  }
  renameSync(tmpPath, filePath)
}

/**
 * Runtime-agnostic Memory service:
 * - Single source of truth in SQLite (`memory_entries` + FTS5 trigram index)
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
    const activeEntries = this.store.listAllActiveMemoryForBot(botId)
    const totalActiveCount = this.store.countActiveMemoryForBot(botId)
    const markdown = renderMemoryMarkdownProjection({
      botId,
      ...(bot?.name ? { botName: bot.name } : {}),
      entries: activeEntries,
      totalActiveCount,
      generatedAtMs: nowMs,
    })
    atomicWritePrivate(filePath, markdown)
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
    options: MemoryQueryOptions = {},
    telemetry: { readonly recordRecall?: boolean; readonly nowMs?: number } = {},
  ): MemoryPageResult {
    const page = this.store.listMemoryEntriesPage(options)
    if (telemetry.recordRecall && options.query?.trim() && page.entries.length > 0) {
      const activeIds = page.entries.filter((e) => e.status === 'active').map((e) => e.id)
      if (activeIds.length > 0) {
        this.store.recordMemoryRecalls(activeIds, telemetry.nowMs ?? Date.now())
      }
    }
    return page
  }

  list(
    options: MemoryQueryOptions = {},
    telemetry: { readonly recordRecall?: boolean; readonly nowMs?: number } = {},
  ): LarkMemoryEntry[] {
    return [...this.listPage(options, telemetry).entries]
  }

  listAllActive(botId: string, maxRows?: number): LarkMemoryEntry[] {
    return this.store.listAllActiveMemoryForBot(botId, maxRows)
  }

  getFacets(botId?: string, topTagLimit?: number): MemoryFacets {
    return this.store.getMemoryFacets(botId, topTagLimit)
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

  upsert(input: MemoryUpsertInput, nowMs = Date.now()): MemoryUpsertOutcome {
    const outcome = this.store.upsertMemoryEntry(input, nowMs)
    this.recordMutation(outcome.entry.botId, outcome.action)
    if (outcome.supersededEntry) {
      this.recordMutation(outcome.entry.botId, 'superseded')
    }
    this.syncMirrorBestEffort(outcome.entry.botId, nowMs)
    return outcome
  }

  update(id: string, patch: MemoryUpdateInput, nowMs = Date.now()): LarkMemoryEntry | undefined {
    const updated = this.store.updateMemoryEntry(id, patch, nowMs)
    if (!updated) return undefined
    this.recordMutation(updated.botId, 'updated')
    this.syncMirrorBestEffort(updated.botId, nowMs)
    return updated
  }

  supersede(
    oldId: string,
    input: {
      readonly reason: string
      readonly replacement?: Omit<MemoryUpsertInput, 'botId' | 'supersedesId' | 'supersedeReason'>
    },
    nowMs = Date.now(),
  ): MemorySupersedeOutcome | undefined {
    const outcome = this.store.supersedeMemoryEntry(oldId, input, nowMs)
    if (!outcome) return undefined
    this.recordMutation(outcome.oldEntry.botId, 'superseded')
    if (outcome.replacementEntry) {
      this.recordMutation(outcome.oldEntry.botId, 'created')
    }
    this.syncMirrorBestEffort(outcome.oldEntry.botId, nowMs)
    return outcome
  }

  archive(id: string, reason?: string, nowMs = Date.now()): LarkMemoryEntry | undefined {
    const archived = this.store.archiveMemoryEntry(id, reason, nowMs)
    if (!archived) return undefined
    this.recordMutation(archived.botId, 'archived')
    this.syncMirrorBestEffort(archived.botId, nowMs)
    return archived
  }

  deleteHard(id: string, nowMs = Date.now()): LarkMemoryEntry | undefined {
    const deleted = this.store.deleteMemoryEntryHard(id)
    if (!deleted) return undefined
    this.recordMutation(deleted.botId, 'archived')
    this.syncMirrorBestEffort(deleted.botId, nowMs)
    return deleted
  }

  /**
   * Refreshes `lastVerifiedAtMs` for active entries confirmed accurate against code/reality
   * without mutating content or inflating `updated` counts.
   */
  verify(
    ids: readonly string[],
    options: { readonly botId?: string } = {},
    nowMs = Date.now(),
  ): {
    readonly verifiedIds: readonly string[]
    readonly missingIds: readonly string[]
    readonly verifiedAtMs: number
  } {
    const result = this.store.verifyMemoryEntries(ids, options, nowMs)
    if (result.verifiedIds.length > 0) {
      if (options.botId?.trim()) {
        this.recordMutationCount(options.botId.trim(), 'verified', result.verifiedIds.length)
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
      for (const bid of result.touchedBotIds) {
        this.syncMirrorBestEffort(bid, nowMs)
      }
    }
    return {
      verifiedIds: result.verifiedIds,
      missingIds: result.missingIds,
      verifiedAtMs: nowMs,
    }
  }

  /**
   * Builds Layer 1 progressive disclosure `<memory>` reminder for a new session:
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
    } = {},
  ): string | undefined {
    const nowMs = options.nowMs ?? Date.now()
    const scopedActive = this.store.listActiveMemoryForContext(context)
    const ranked = rankMemoryEntriesForContext(scopedActive, context, nowMs)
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
    })
    if (!composed) return undefined
    if (composed.expandedEntryIds.length > 0) {
      this.store.recordMemoryRecalls(composed.expandedEntryIds, nowMs)
    }
    return composed.reminder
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

  private syncMirrorBestEffort(botId: string, nowMs: number): void {
    try {
      this.ensureMarkdownMirror(botId, nowMs)
    } catch {
      // SQLite transaction already succeeded; markdown mirror is derived best-effort.
    }
  }
}
