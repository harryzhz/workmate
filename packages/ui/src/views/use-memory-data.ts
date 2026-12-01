import { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeApi } from '../api.js'
import type { MemoryEntry, MemoryFacets } from '../types.js'
import { GRAPH_MAX_ENTRIES, type MemoryViewMode } from './memory-graph-model.js'
import type { MemoryHistoryFilter, MemoryNavNode, MemorySortBy } from './memory-model.js'

export const MEMORY_LIST_PAGE_SIZE = 100
const SEARCH_DEBOUNCE_MS = 160
const POLL_INTERVAL_MS = 12_000

interface MemoryGraphCacheEntry {
  readonly entries: MemoryEntry[]
  readonly total: number
  readonly markdownPath: string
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
}): Parameters<typeof bridgeApi.memories>[0] {
  const { botId, nav, historyFilter, sortBy, query, offset = 0 } = input
  const cleanQuery = query.trim()
  const base: Parameters<typeof bridgeApi.memories>[0] = {
    ...(botId ? { botId } : {}),
    sortBy,
    ...(cleanQuery ? { q: cleanQuery } : {}),
    limit: MEMORY_LIST_PAGE_SIZE,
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
      })
      .then((res) => {
        const entries = res.entries ?? []
        setBoundedCache(
          GRAPH_SWR_CACHE,
          cacheKey,
          {
            entries,
            total: res.total ?? entries.length,
            markdownPath: res.markdownPath ?? '',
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
  const [graphEntries, setGraphEntries] = useState<MemoryEntry[]>(() => initialGraph?.entries ?? [])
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

  const loadFacets = useCallback(async () => {
    const seq = ++facetsSeqRef.current
    const cached = FACETS_SWR_CACHE.get(botKey)
    if (cached) {
      setFacets(cached.facets)
      if (cached.markdownPath) setMarkdownPath(cached.markdownPath)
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
      setFacets(res.facets)
      if (res.markdownPath !== undefined) setMarkdownPath(res.markdownPath)
    } catch {
      // Non-fatal: primary list/graph error handling surfaces connectivity issues.
    }
  }, [botId, botKey])

  const loadGraph = useCallback(
    async (silent = false) => {
      const seq = ++graphSeqRef.current
      const cached = GRAPH_SWR_CACHE.get(botKey)
      if (cached) {
        setGraphEntries(cached.entries)
        if (cached.markdownPath) setMarkdownPath(cached.markdownPath)
        setGraphLoading(false)
      } else if (!silent) {
        setGraphLoading(true)
      }
      try {
        const res = await bridgeApi.memories({
          ...(botId ? { botId } : {}),
          status: 'all',
          sortBy: 'priority',
          limit: GRAPH_MAX_ENTRIES,
        })
        if (seq !== graphSeqRef.current) return
        const entries = res.entries ?? []
        const nextPath = res.markdownPath ?? ''
        setBoundedCache(
          GRAPH_SWR_CACHE,
          botKey,
          {
            entries,
            total: res.total ?? entries.length,
            markdownPath: nextPath,
          },
          MAX_BOT_CACHE_ENTRIES,
        )
        setGraphEntries(entries)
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
      const cached = LIST_SWR_CACHE.get(listCacheKey)
      if (cached) {
        setListEntries(cached.entries)
        setListTotal(cached.total)
        setHasMore(cached.hasMore)
        setListLoading(false)
      } else if (!silent) {
        setListLoading(true)
      }
      try {
        const res = await bridgeApi.memories(
          buildListQueryParams({
            botId,
            nav,
            historyFilter,
            sortBy,
            query: debouncedQuery,
            offset: 0,
          }),
        )
        if (seq !== listSeqRef.current) return
        const entries = res.entries ?? []
        const total = res.total ?? entries.length
        const nextHasMore = res.hasMore ?? entries.length < total
        const nextPath = res.markdownPath ?? ''
        setBoundedCache(
          LIST_SWR_CACHE,
          listCacheKey,
          {
            entries,
            total,
            hasMore: nextHasMore,
            markdownPath: nextPath,
          },
          MAX_LIST_CACHE_ENTRIES,
        )
        setListEntries(entries)
        setListTotal(total)
        setHasMore(nextHasMore)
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
      GRAPH_SWR_CACHE.delete(botKey)
      FACETS_SWR_CACHE.delete(botKey)
      for (const key of LIST_SWR_CACHE.keys()) {
        if (key.startsWith(`${botKey}|`)) LIST_SWR_CACHE.delete(key)
      }
      const tasks: Array<Promise<unknown>> = [loadFacets()]
      if (viewMode === 'graph') tasks.push(loadGraph(silent))
      else if (viewMode === 'columns') tasks.push(loadListPage(silent))
      await Promise.all(tasks)
    },
    [botKey, viewMode, loadFacets, loadGraph, loadListPage],
  )

  // Initial & reactive loads
  useEffect(() => {
    void loadFacets()
  }, [loadFacets, revision])

  useEffect(() => {
    if (viewMode === 'graph') {
      void loadGraph(GRAPH_SWR_CACHE.has(botKey))
    }
  }, [viewMode, loadGraph, revision, botKey])

  useEffect(() => {
    if (viewMode === 'columns') {
      void loadListPage(LIST_SWR_CACHE.has(listCacheKey))
    }
  }, [viewMode, loadListPage, revision, listCacheKey])

  // Visibility-aware background refresh (skips wasted polling when browser tab is hidden)
  useEffect(() => {
    if (viewMode === 'dreaming') return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      void refreshActiveView(true)
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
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
    graphEntries,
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
