import { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeApi } from '../api.js'
import type { MemoryEntry, MemoryFacets, MemorySemanticEdge } from '../types.js'
import { startVisibilityAwarePolling } from '../visibility-poll.js'
import { GRAPH_MAX_ENTRIES, type MemoryViewMode } from './memory-graph-model.js'
import type { MemoryHistoryFilter, MemoryNavNode, MemorySortBy } from './memory-model.js'

export const MEMORY_LIST_PAGE_SIZE = 100
export const MAX_MEMORY_LIST_REFRESH_LIMIT = 500
const SEARCH_DEBOUNCE_MS = 160
const POLL_INTERVAL_MS = 12_000

interface MemoryGraphCacheEntry {
  readonly entries: MemoryEntry[]
  readonly semanticEdges: MemorySemanticEdge[]
  readonly total: number
  readonly markdownPath: string
  readonly signature: string
}

interface MemoryFacetsCacheEntry {
  readonly facets: MemoryFacets
  readonly markdownPath: string
}

interface MemoryListCacheEntry {
  readonly entries: MemoryEntry[]
  readonly total: number
  readonly hasMore: boolean
  readonly markdownPath: string
  readonly signature: string
}

export interface MemoryLineageState {
  readonly entryId: string
  readonly predecessors: readonly MemoryEntry[]
  readonly replacementEntry?: MemoryEntry
}

const GRAPH_SWR_CACHE = new Map<string, MemoryGraphCacheEntry>()
const FACETS_SWR_CACHE = new Map<string, MemoryFacetsCacheEntry>()
const LIST_SWR_CACHE = new Map<string, MemoryListCacheEntry>()
const PREFETCH_IN_FLIGHT = new Map<string, Promise<void>>()

const MAX_BOT_CACHE_ENTRIES = 16
const MAX_LIST_CACHE_ENTRIES = 32

export function clearMemoryDataCachesForTest(): void {
  GRAPH_SWR_CACHE.clear()
  FACETS_SWR_CACHE.clear()
  LIST_SWR_CACHE.clear()
  PREFETCH_IN_FLIGHT.clear()
}

export function resolveSilentListRefreshLimit(
  loadedCount: number,
  pageSize = MEMORY_LIST_PAGE_SIZE,
): number {
  return Math.min(MAX_MEMORY_LIST_REFRESH_LIMIT, Math.max(pageSize, Math.floor(loadedCount)))
}

export function computeMemoryEntriesSignature(entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) return '0'
  return entries
    .map(
      (e) =>
        `${e.id}|${e.botId}|${e.scope}|${e.scopeId}|${e.type}|${e.status}|${e.pinned ? 1 : 0}|${e.updatedAtMs}|${e.lastVerifiedAtMs}|${e.recallCount}|${e.supersededBy ?? ''}|${e.isSharedFromPeer ? 1 : 0}|${e.title}|${e.tags.join(',')}`,
    )
    .join('\n')
}

export function computeSemanticEdgesSignature(edges: readonly MemorySemanticEdge[]): string {
  if (edges.length === 0) return '0'
  return edges
    .map((edge) => `${edge.source}|${edge.target}|${edge.weight}|${edge.reason}`)
    .join('\n')
}

export function computeMemoryGraphSnapshotSignature(
  entries: readonly MemoryEntry[],
  semanticEdges: readonly MemorySemanticEdge[],
): string {
  return `${computeMemoryEntriesSignature(entries)}\n---\n${computeSemanticEdgesSignature(semanticEdges)}`
}

export function computeMemoryListSnapshotSignature(
  entries: readonly MemoryEntry[],
  total: number,
  hasMore: boolean,
): string {
  return `${total}|${hasMore ? 1 : 0}\n${computeMemoryEntriesSignature(entries)}`
}

/**
 * Selects the graph snapshot strictly for `targetBotKey`, returning an empty snapshot whenever
 * the in-flight graph state still belongs to another bot perspective (`graphBotKey !== targetBotKey`).
 * Prevents cross-bot transition-frame leakage of `isSharedFromPeer` entries when switching bots.
 */
export function selectScopedGraphSnapshot(input: {
  readonly targetBotKey: string
  readonly graphBotKey: string
  readonly entries: readonly MemoryEntry[]
  readonly semanticEdges: readonly MemorySemanticEdge[]
}): {
  readonly entries: readonly MemoryEntry[]
  readonly semanticEdges: readonly MemorySemanticEdge[]
} {
  if (!input.graphBotKey || input.graphBotKey !== input.targetBotKey) {
    return { entries: [], semanticEdges: [] }
  }
  if (input.targetBotKey === '__all__') {
    return { entries: input.entries, semanticEdges: input.semanticEdges }
  }
  const filteredEntries = input.entries.filter(
    (e) => e.botId === input.targetBotKey || e.isSharedFromPeer,
  )
  return {
    entries: filteredEntries,
    semanticEdges: input.semanticEdges,
  }
}

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function buildListQueryParams(input: {
  readonly botId: string
  readonly nav: MemoryNavNode
  readonly historyFilter: MemoryHistoryFilter
  readonly sortBy: MemorySortBy
  readonly query: string
  readonly offset?: number
  readonly limit?: number
}): Parameters<typeof bridgeApi.memories>[0] {
  const {
    botId,
    nav,
    historyFilter,
    sortBy,
    query,
    offset = 0,
    limit = MEMORY_LIST_PAGE_SIZE,
  } = input
  const cleanQuery = query.trim()
  const base: Parameters<typeof bridgeApi.memories>[0] = {
    ...(botId ? { botId } : {}),
    sortBy,
    ...(cleanQuery ? { q: cleanQuery } : {}),
    limit,
    ...(offset > 0 ? { offset } : {}),
  }

  if (nav.kind === 'history') {
    return {
      ...base,
      status: historyFilter === 'all' ? 'history' : historyFilter,
    }
  }
  if (nav.kind === 'pinned') {
    return { ...base, status: 'active', pinned: true }
  }
  if (nav.kind === 'type') {
    return { ...base, status: 'active', type: nav.type }
  }
  if (nav.kind === 'scope') {
    return {
      ...base,
      status: 'active',
      scope: nav.scope,
      ...(nav.scopeId ? { scopeId: nav.scopeId } : {}),
    }
  }
  if (nav.kind === 'tag') {
    return { ...base, status: 'active', tag: nav.tag }
  }
  return { ...base, status: 'active' }
}

function buildListCacheKey(input: {
  readonly botId: string
  readonly nav: MemoryNavNode
  readonly historyFilter: MemoryHistoryFilter
  readonly sortBy: MemorySortBy
  readonly query: string
}): string {
  const navKey =
    input.nav.kind === 'type'
      ? `type:${input.nav.type}`
      : input.nav.kind === 'tag'
        ? `tag:${input.nav.tag.toLowerCase()}`
        : input.nav.kind === 'scope'
          ? `scope:${input.nav.scope}:${input.nav.scopeId ?? ''}`
          : input.nav.kind === 'history'
            ? `history:${input.historyFilter}`
            : input.nav.kind
  return `${input.botId || '__all__'}|${navKey}|${input.sortBy}|${input.query.trim().toLowerCase()}`
}

/** Warm MemoryView facets + top-priority graph SWR cache quietly so opening 记忆库 renders on frame 0. */
export function prefetchMemories(botId?: string): Promise<void> {
  const scoped = botId?.trim() || ''
  const cacheKey = scoped || '__all__'
  if (GRAPH_SWR_CACHE.has(cacheKey) && FACETS_SWR_CACHE.has(cacheKey)) return Promise.resolve()
  const existing = PREFETCH_IN_FLIGHT.get(cacheKey)
  if (existing) return existing

  const task = Promise.all([
    bridgeApi.memoryFacets(scoped || undefined).then((res) => {
      setBoundedCache(
        FACETS_SWR_CACHE,
        cacheKey,
        {
          facets: res.facets,
          markdownPath: res.markdownPath ?? '',
        },
        MAX_BOT_CACHE_ENTRIES,
      )
    }),
    bridgeApi
      .memories({
        ...(scoped ? { botId: scoped } : {}),
        status: 'all',
        sortBy: 'priority',
        limit: GRAPH_MAX_ENTRIES,
        includeSemanticEdges: true,
      })
      .then((res) => {
        const entries = res.entries ?? []
        const semanticEdges = res.semanticEdges ?? []
        setBoundedCache(
          GRAPH_SWR_CACHE,
          cacheKey,
          {
            entries,
            semanticEdges,
            total: res.total ?? entries.length,
            markdownPath: res.markdownPath ?? '',
            signature: computeMemoryGraphSnapshotSignature(entries, semanticEdges),
          },
          MAX_BOT_CACHE_ENTRIES,
        )
      }),
  ])
    .then(() => undefined)
    .catch(() => {
      // Non-fatal background warm-up.
    })
    .finally(() => {
      if (PREFETCH_IN_FLIGHT.get(cacheKey) === task) {
        PREFETCH_IN_FLIGHT.delete(cacheKey)
      }
    })
  PREFETCH_IN_FLIGHT.set(cacheKey, task)
  return task
}

export function useMemoryData(input: {
  readonly botId: string
  readonly viewMode: MemoryViewMode
  readonly nav: MemoryNavNode
  readonly historyFilter: MemoryHistoryFilter
  readonly sortBy: MemorySortBy
  readonly query: string
  readonly revision: number
  readonly activeDetailId: string | null
}) {
  const { botId, viewMode, nav, historyFilter, sortBy, query, revision, activeDetailId } = input
  const botKey = botId || '__all__'

  const [debouncedQuery, setDebouncedQuery] = useState(query)
  useEffect(() => {
    if (!query.trim()) {
      setDebouncedQuery('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query])

  const listCacheKey = buildListCacheKey({
    botId,
    nav,
    historyFilter,
    sortBy,
    query: debouncedQuery,
  })

  const initialGraph = GRAPH_SWR_CACHE.get(botKey)
  const initialFacets = FACETS_SWR_CACHE.get(botKey)
  const initialList = LIST_SWR_CACHE.get(listCacheKey)

  const [facets, setFacets] = useState<MemoryFacets | null>(() => initialFacets?.facets ?? null)
  const [markdownPath, setMarkdownPath] = useState(
    () => initialFacets?.markdownPath ?? initialGraph?.markdownPath ?? '',
  )
  const [graphBotKey, setGraphBotKey] = useState<string>(() => (initialGraph ? botKey : ''))
  const [graphEntries, setGraphEntries] = useState<MemoryEntry[]>(() => initialGraph?.entries ?? [])
  const [graphSemanticEdges, setGraphSemanticEdges] = useState<MemorySemanticEdge[]>(
    () => initialGraph?.semanticEdges ?? [],
  )
  const [graphLoading, setGraphLoading] = useState(() => !initialGraph)
  const [listEntries, setListEntries] = useState<MemoryEntry[]>(() => initialList?.entries ?? [])
  const [listTotal, setListTotal] = useState(() => initialList?.total ?? 0)
  const [hasMore, setHasMore] = useState(() => initialList?.hasMore ?? false)
  const [listLoading, setListLoading] = useState(() => !initialList)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [lineage, setLineage] = useState<MemoryLineageState | null>(null)

  const facetsSeqRef = useRef(0)
  const graphSeqRef = useRef(0)
  const listSeqRef = useRef(0)
  const lineageSeqRef = useRef(0)

  const activeFacetsBotKeyRef = useRef<string>(initialFacets ? botKey : '')
  const activeGraphBotKeyRef = useRef<string>(initialGraph ? botKey : '')
  const graphSnapshotSigRef = useRef<string>(initialGraph?.signature ?? '')
  const activeListKeyRef = useRef<string>(initialList ? listCacheKey : '')
  const listSnapshotSigRef = useRef<string>(initialList?.signature ?? '')
  const loadedListCountRef = useRef<number>(initialList?.entries.length ?? 0)

  const loadFacets = useCallback(
    async (silent = false) => {
      const seq = ++facetsSeqRef.current
      const sameFacetsBotKey = activeFacetsBotKeyRef.current === botKey
      if (!silent) {
        const cached = FACETS_SWR_CACHE.get(botKey)
        if (cached) {
          activeFacetsBotKeyRef.current = botKey
          setFacets(cached.facets)
          if (cached.markdownPath) setMarkdownPath(cached.markdownPath)
        } else if (!sameFacetsBotKey) {
          activeFacetsBotKeyRef.current = ''
          setFacets(null)
        }
      }
      try {
        const res = await bridgeApi.memoryFacets(botId || undefined)
        if (seq !== facetsSeqRef.current) return
        setBoundedCache(
          FACETS_SWR_CACHE,
          botKey,
          {
            facets: res.facets,
            markdownPath: res.markdownPath ?? '',
          },
          MAX_BOT_CACHE_ENTRIES,
        )
        activeFacetsBotKeyRef.current = botKey
        setFacets(res.facets)
        if (res.markdownPath !== undefined) setMarkdownPath(res.markdownPath)
      } catch {
        // Non-fatal: primary list/graph error handling surfaces connectivity issues.
      }
    },
    [botId, botKey],
  )

  const loadGraph = useCallback(
    async (silent = false) => {
      const seq = ++graphSeqRef.current
      const sameBotKey = activeGraphBotKeyRef.current === botKey
      if (!silent) {
        const cached = GRAPH_SWR_CACHE.get(botKey)
        if (cached) {
          if (!sameBotKey || cached.signature !== graphSnapshotSigRef.current) {
            setGraphBotKey(botKey)
            setGraphEntries(cached.entries)
            setGraphSemanticEdges(cached.semanticEdges)
            activeGraphBotKeyRef.current = botKey
            graphSnapshotSigRef.current = cached.signature
          }
          if (cached.markdownPath) setMarkdownPath(cached.markdownPath)
          setGraphLoading(false)
        } else {
          if (!sameBotKey) {
            // Clear stale previous-bot snapshot immediately so cross-bot shared entries never flash.
            activeGraphBotKeyRef.current = ''
            graphSnapshotSigRef.current = ''
            setGraphBotKey('')
            setGraphEntries([])
            setGraphSemanticEdges([])
          }
          setGraphLoading(true)
        }
      }
      try {
        const res = await bridgeApi.memories({
          ...(botId ? { botId } : {}),
          status: 'all',
          sortBy: 'priority',
          limit: GRAPH_MAX_ENTRIES,
          includeSemanticEdges: true,
        })
        if (seq !== graphSeqRef.current) return
        const entries = res.entries ?? []
        const semanticEdges = res.semanticEdges ?? []
        const nextPath = res.markdownPath ?? ''
        const nextSig = computeMemoryGraphSnapshotSignature(entries, semanticEdges)
        setBoundedCache(
          GRAPH_SWR_CACHE,
          botKey,
          {
            entries,
            semanticEdges,
            total: res.total ?? entries.length,
            markdownPath: nextPath,
            signature: nextSig,
          },
          MAX_BOT_CACHE_ENTRIES,
        )
        // Skip React state replacement when silent background refresh matches current snapshot,
        // keeping graph object references and user camera/physics state untouched.
        if (activeGraphBotKeyRef.current !== botKey || nextSig !== graphSnapshotSigRef.current) {
          activeGraphBotKeyRef.current = botKey
          graphSnapshotSigRef.current = nextSig
          setGraphBotKey(botKey)
          setGraphEntries(entries)
          setGraphSemanticEdges(semanticEdges)
        }
        if (nextPath) setMarkdownPath(nextPath)
        setLoadError('')
      } catch (err) {
        if (seq !== graphSeqRef.current) return
        setLoadError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === graphSeqRef.current) setGraphLoading(false)
      }
    },
    [botId, botKey],
  )

  const loadListPage = useCallback(
    async (silent = false) => {
      const seq = ++listSeqRef.current
      const sameListKey = activeListKeyRef.current === listCacheKey
      if (!silent) {
        const cached = LIST_SWR_CACHE.get(listCacheKey)
        if (cached) {
          if (!sameListKey || cached.signature !== listSnapshotSigRef.current) {
            setListEntries(cached.entries)
            setListTotal(cached.total)
            setHasMore(cached.hasMore)
            activeListKeyRef.current = listCacheKey
            listSnapshotSigRef.current = cached.signature
            loadedListCountRef.current = cached.entries.length
          }
          setListLoading(false)
        } else {
          setListLoading(true)
        }
      }
      const refreshLimit =
        sameListKey && loadedListCountRef.current > MEMORY_LIST_PAGE_SIZE
          ? resolveSilentListRefreshLimit(loadedListCountRef.current)
          : MEMORY_LIST_PAGE_SIZE
      try {
        const res = await bridgeApi.memories(
          buildListQueryParams({
            botId,
            nav,
            historyFilter,
            sortBy,
            query: debouncedQuery,
            offset: 0,
            limit: refreshLimit,
          }),
        )
        if (seq !== listSeqRef.current) return
        const entries = res.entries ?? []
        const total = res.total ?? entries.length
        const nextHasMore = res.hasMore ?? entries.length < total
        const nextPath = res.markdownPath ?? ''
        const nextSig = computeMemoryListSnapshotSignature(entries, total, nextHasMore)
        setBoundedCache(
          LIST_SWR_CACHE,
          listCacheKey,
          {
            entries,
            total,
            hasMore: nextHasMore,
            markdownPath: nextPath,
            signature: nextSig,
          },
          MAX_LIST_CACHE_ENTRIES,
        )
        if (activeListKeyRef.current !== listCacheKey || nextSig !== listSnapshotSigRef.current) {
          activeListKeyRef.current = listCacheKey
          listSnapshotSigRef.current = nextSig
          loadedListCountRef.current = entries.length
          setListEntries(entries)
          setListTotal(total)
          setHasMore(nextHasMore)
        }
        if (nextPath) setMarkdownPath(nextPath)
        setLoadError('')
      } catch (err) {
        if (seq !== listSeqRef.current) return
        setLoadError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === listSeqRef.current) setListLoading(false)
      }
    },
    [botId, nav, historyFilter, sortBy, debouncedQuery, listCacheKey],
  )

  const loadMoreList = useCallback(async () => {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    const seq = listSeqRef.current
    try {
      const res = await bridgeApi.memories(
        buildListQueryParams({
          botId,
          nav,
          historyFilter,
          sortBy,
          query: debouncedQuery,
          offset: listEntries.length,
        }),
      )
      if (seq !== listSeqRef.current) return
      const incoming = res.entries ?? []
      setListEntries((prev) => {
        const seen = new Set(prev.map((e) => e.id))
        const merged = [...prev]
        for (const item of incoming) {
          if (!seen.has(item.id)) merged.push(item)
        }
        const total = res.total ?? merged.length
        const nextHasMore = res.hasMore ?? merged.length < total
        const nextSig = computeMemoryListSnapshotSignature(merged, total, nextHasMore)
        activeListKeyRef.current = listCacheKey
        listSnapshotSigRef.current = nextSig
        loadedListCountRef.current = merged.length
        setListTotal(total)
        setHasMore(nextHasMore)
        setBoundedCache(
          LIST_SWR_CACHE,
          listCacheKey,
          {
            entries: merged,
            total,
            hasMore: nextHasMore,
            markdownPath: res.markdownPath ?? markdownPath,
            signature: nextSig,
          },
          MAX_LIST_CACHE_ENTRIES,
        )
        return merged
      })
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, hasMore, botId, nav, historyFilter, sortBy, debouncedQuery, listEntries.length, listCacheKey, markdownPath])

  const refreshActiveView = useCallback(
    async (silent = true) => {
      if (!silent) {
        GRAPH_SWR_CACHE.delete(botKey)
        FACETS_SWR_CACHE.delete(botKey)
        for (const key of LIST_SWR_CACHE.keys()) {
          if (key.startsWith(`${botKey}|`)) LIST_SWR_CACHE.delete(key)
        }
      }
      const tasks: Array<Promise<unknown>> = [loadFacets(silent)]
      if (viewMode === 'graph') tasks.push(loadGraph(silent))
      else if (viewMode === 'columns') tasks.push(loadListPage(silent))
      await Promise.all(tasks)
    },
    [botKey, viewMode, loadFacets, loadGraph, loadListPage],
  )

  // Initial & reactive loads
  useEffect(() => {
    void loadFacets(false)
  }, [loadFacets, revision])

  useEffect(() => {
    if (viewMode === 'graph') {
      void loadGraph(GRAPH_SWR_CACHE.has(botKey) && activeGraphBotKeyRef.current === botKey)
    }
  }, [viewMode, loadGraph, revision, botKey])

  useEffect(() => {
    if (viewMode === 'columns') {
      void loadListPage(LIST_SWR_CACHE.has(listCacheKey) && activeListKeyRef.current === listCacheKey)
    }
  }, [viewMode, loadListPage, revision, listCacheKey])

  // Visibility-aware background refresh (pauses while hidden and catches up on return to visible)
  useEffect(() => {
    if (viewMode === 'dreaming') return
    return startVisibilityAwarePolling({
      intervalMs: POLL_INTERVAL_MS,
      onTick: () => {
        void refreshActiveView(true)
      },
    })
  }, [viewMode, refreshActiveView])

  // On-demand lineage fetch so cross-page predecessors/replacements always resolve cleanly
  useEffect(() => {
    if (!activeDetailId) {
      setLineage(null)
      return
    }
    const seq = ++lineageSeqRef.current
    bridgeApi
      .memory(activeDetailId, { includeLineage: true })
      .then((res) => {
        if (seq !== lineageSeqRef.current) return
        setLineage({
          entryId: activeDetailId,
          predecessors: res.predecessors ?? [],
          ...(res.replacementEntry ? { replacementEntry: res.replacementEntry } : {}),
        })
      })
      .catch(() => {
        // Non-fatal: caller falls back to local entries when lineage endpoint is unavailable.
      })
  }, [activeDetailId, revision])

  const fetchEntryById = useCallback(async (id: string): Promise<MemoryEntry | undefined> => {
    try {
      const res = await bridgeApi.memory(id)
      return res.entry
    } catch {
      return undefined
    }
  }, [])

  return {
    facets,
    markdownPath,
    graphBotKey,
    graphEntries,
    graphSemanticEdges,
    graphLoading,
    listEntries,
    listTotal,
    hasMore,
    listLoading,
    loadingMore,
    loadError,
    lineage,
    loadMoreList,
    refreshActiveView,
    fetchEntryById,
  }
}
