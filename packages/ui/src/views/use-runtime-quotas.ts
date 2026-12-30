import { useCallback, useEffect, useRef, useState } from 'react'
import { bridgeApi } from '../api.js'
import type { RuntimeSubscriptionQuotasPayload } from '../types.js'
import { resolveRuntimeQuotaFetchPlan, type RuntimeQuotaFetchMode } from './runtime-quota-model.js'

interface QuotaView {
  data: RuntimeSubscriptionQuotasPayload | null
  loading: boolean
  error: string
}

const INITIAL: QuotaView = { data: null, loading: true, error: '' }

export function useRuntimeQuotas(active: boolean, onToast: (text: string, ok?: boolean) => void) {
  const [view, setView] = useState(INITIAL)
  const current = useRef(view)
  current.current = view
  const toast = useRef(onToast)
  toast.current = onToast
  const pending = useRef<{ controller: AbortController; mode: RuntimeQuotaFetchMode } | null>(null)
  const expiresAt = useRef<number | undefined>(undefined)

  const load = useCallback(async (mode: RuntimeQuotaFetchMode) => {
    if (mode === 'background' && (expiresAt.current === undefined || Date.now() < expiresAt.current)) return
    if (pending.current) {
      if (mode !== 'manual' || pending.current.mode !== 'background') return
      pending.current.controller.abort()
    }

    const plan = resolveRuntimeQuotaFetchPlan(mode)
    const controller = new AbortController()
    const { signal } = controller
    pending.current = { controller, mode }
    // Only the server knows which accounts are still authorized when re-entering the overview.
    let data = mode === 'enter' ? null : current.current.data
    if (plan.showLoading) {
      if (data) data = { ...data, items: data.items.map(item => ({ ...item, refreshing: true })) }
      setView({ data, loading: true, error: '' })
    }

    try {
      let progress: string | undefined = 'start'
      do {
        const result = await bridgeApi.observabilityRuntimeQuotas({
          ...(progress === 'start' && plan.refresh ? { refresh: true } : {}),
          progress,
          signal,
        })
        if (signal.aborted) return
        if (result.invalidated) {
          expiresAt.current = undefined
          setView({ data: null, loading: false, error: '本次查询已失效，请重新刷新' })
          return
        }
        data = result
        progress = result.nextCursor
        if (!progress) expiresAt.current = result.generatedAtMs + result.ttlMs
        setView({ data, loading: Boolean(progress), error: '' })
      } while (progress)
    } catch (err) {
      if (signal.aborted) return
      const error = (err instanceof Error ? err.message : String(err)).trim() || '请求失败'
      if (data) {
        data = {
          ...data,
          items: data.items.map(item => item.refreshing
            ? { ...item, refreshing: false, stale: true, error: item.error || error }
            : item),
        }
      }
      setView({ data, loading: false, error })
      if (plan.toastErrorWhenCached && data?.items.length) {
        toast.current(`订阅额度刷新失败：${error}`, false)
      }
    } finally {
      if (pending.current?.controller === controller) pending.current = null
    }
  }, [])

  useEffect(() => {
    if (!active) {
      setView(INITIAL)
      return
    }
    void load('enter')
    return () => {
      pending.current?.controller.abort()
      pending.current = null
      expiresAt.current = undefined
    }
  }, [active, load])

  return { ...view, load }
}
