import { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeApi } from '../api.js'
import { resolveEffectiveBotId } from '../components/fields.js'
import { publishWaitingTotal } from '../components/TaskBadge.js'
import type { TaskQuery, TasksPayload, TaskView } from '../types.js'
import { startVisibilityAwarePolling } from '../visibility-poll.js'
import { clampTaskPages, INITIAL_TASK_QUERY, resetTaskPages } from './task-model.js'

export function useTasks(revision: number) {
  const [query, setQuery] = useState(INITIAL_TASK_QUERY)
  const [search, setSearch] = useState('')
  const listStatus = useRef<TaskQuery['status']>(undefined)
  const [selected, setSelected] = useState<TaskView | null>(null)
  const [snapshot, setSnapshot] = useState<{ data: TasksPayload; query: TaskQuery; at: number }>()
  const [error, setError] = useState('')
  const selectedId = selected?.id
  const currentRefresh = useRef<() => Promise<void>>(async () => {})
  const refresh = useCallback(() => currentRefresh.current(), [])

  useEffect(() => {
    const q = search.trim()
    if (q === (query.q ?? '')) return
    const timer = window.setTimeout(() => setQuery(old => resetTaskPages(old, { q })), 180)
    return () => window.clearTimeout(timer)
  }, [search, query.q])

  useEffect(() => {
    let pending: AbortController | undefined
    async function request() {
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      try {
        const data = await bridgeApi.tasks({ ...query, selectedId }, controller.signal)
        if (controller.signal.aborted) return
        publishWaitingTotal(data.waitingTotal)
        setError('')
        setSnapshot({ data, query, at: Date.now() })
        if (selectedId) setSelected(old => old?.id === selectedId ? data.selectedTask ?? null : old)
        const botId = resolveEffectiveBotId(query.botId ?? '', data.bots)
        const source = data.sources.some(item => item.value === query.source) ? query.source : ''
        const next = botId !== (query.botId ?? '') || source !== (query.source ?? '')
          ? resetTaskPages(query, { botId, source })
          : clampTaskPages(query, data.counts)
        if (next !== query) setQuery(old => old === query ? next : old)
      } catch (err) {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
        setSnapshot(undefined)
        publishWaitingTotal(null)
      } finally {
        if (pending === controller) pending = undefined
      }
    }
    currentRefresh.current = request
    void request()
    const stop = startVisibilityAwarePolling({
      intervalMs: 6000,
      onTick: () => { if (!pending) void request() },
    })
    return () => {
      currentRefresh.current = async () => {}
      pending?.abort()
      stop()
    }
  }, [query, selectedId, revision])

  return {
    query, search, selected: error ? null : selected, snapshot, error, refresh, setSelected, setSearch,
    filter: (patch: Partial<TaskQuery>) => {
      if (query.view === 'list') listStatus.current = query.status
      const change = query.view === 'board' && patch.view === 'list' ? { status: listStatus.current, ...patch } : patch
      setQuery(old => resetTaskPages(old, change))
    },
    paginate: (patch: Partial<TaskQuery>) => setQuery(old => ({ ...old, ...patch })),
  }
}
