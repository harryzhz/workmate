import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: (props: Record<string, unknown>) => ({ type: 'Button', props }),
  IconRefreshOutlineRegular: (props: Record<string, unknown>) => ({
    type: 'IconRefreshOutlineRegular',
    props,
  }),
  Tag: (props: Record<string, unknown>) => ({ type: 'Tag', props }),
}))

import { bridgeApi, configureBridgeTransport, type BridgeConnectionRpcLike } from '../src/api.js'
import { ensureLarkUiStyles } from '../src/styles.js'
import type { RuntimeSubscriptionQuotasPayload } from '../src/types.js'
import { RuntimeQuotaPanel } from '../src/views/RuntimeQuotaPanel.js'
import {
  formatRuntimeQuotaAmountTitle,
  formatRuntimeQuotaCredits,
  formatRuntimeQuotaPanelSub,
  formatRuntimeQuotaPct,
  formatRuntimeQuotaResetCountdown,
  resolveRuntimeQuotaFetchPlan,
  resolveRuntimeQuotaPanelState,
  resolveRuntimeQuotaTone,
  shouldRenderQuotaGroupHeader,
  sortRuntimeQuotaWindows,
} from '../src/views/runtime-quota-model.js'

const SAMPLE_PAYLOAD: RuntimeSubscriptionQuotasPayload = {
  generatedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
  ttlMs: 300_000,
  items: [
    {
      key: 'agy',
      runtimeId: 'agy',
      runtimeName: 'Antigravity',
      planName: 'Pro',
      status: 'ok',
      groups: [
        {
          id: 'default',
          name: 'Default',
          windows: [
            {
              id: '5h',
              kind: 'five_hour',
              label: '5 小时窗口',
              remainingPct: 82,
            },
          ],
        },
      ],
      fetchedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
    },
  ],
}

const EMPTY_PAYLOAD: RuntimeSubscriptionQuotasPayload = {
  generatedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
  ttlMs: 300_000,
  items: [],
}

interface ReactNodeLike {
  readonly type?: unknown
  readonly props?: Record<string, unknown>
}

function collectNodes(node: unknown, out: ReactNodeLike[] = []): ReactNodeLike[] {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out)
    return out
  }
  const el = node as ReactNodeLike
  if (typeof el.type === 'function') {
    collectNodes((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}), out)
    return out
  }
  out.push(el)
  if (el.props && 'children' in el.props) {
    collectNodes(el.props.children, out)
  }
  return out
}

function collectText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join(' ')
  const el = node as ReactNodeLike
  if (typeof el.type === 'function') {
    return collectText((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}))
  }
  return el.props && 'children' in el.props ? collectText(el.props.children) : ''
}

afterEach(() => {
  configureBridgeTransport(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('runtime-quota-model pure helpers', () => {
  it('sorts windows prioritizing 5-hour and weekly quotas', () => {
    const sorted = sortRuntimeQuotaWindows([
      { id: 'm', kind: 'monthly', label: '月额度', remainingPct: 90 },
      { id: 'o', kind: 'other', label: '其他', remainingPct: 50 },
      { id: 'w', kind: 'weekly', label: '周额度', remainingPct: 30 },
      { id: 'd', kind: 'daily', label: '日额度', remainingPct: 80 },
      { id: '5h', kind: 'five_hour', label: '5 小时窗口', remainingPct: 60 },
    ])
    expect(sorted.map((w) => w.kind)).toEqual(['five_hour', 'weekly', 'daily', 'monthly', 'other'])
  })

  it('computes semantic tones according to >40% / 15%~40% / <15% thresholds', () => {
    expect(resolveRuntimeQuotaTone(100)).toBe('good')
    expect(resolveRuntimeQuotaTone(40.1)).toBe('good')
    expect(resolveRuntimeQuotaTone(40)).toBe('warn')
    expect(resolveRuntimeQuotaTone(15)).toBe('warn')
    expect(resolveRuntimeQuotaTone(14.9)).toBe('bad')
    expect(resolveRuntimeQuotaTone(0)).toBe('bad')
  })

  it('formats remaining percentage, credits, amount tooltips, and reset countdowns', () => {
    expect(formatRuntimeQuotaPct(100)).toBe('100%')
    expect(formatRuntimeQuotaPct(59.6)).toBe('59.6%')
    expect(formatRuntimeQuotaPct(0)).toBe('0%')
    expect(formatRuntimeQuotaPct(112)).toBe('100%')

    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)
    expect(formatRuntimeQuotaResetCountdown(undefined, nowMs, 100)).toEqual({
      text: '额度充足',
      title: '',
    })
    expect(formatRuntimeQuotaResetCountdown(undefined, nowMs, 50)).toEqual({
      text: '',
      title: '',
    })
    expect(formatRuntimeQuotaResetCountdown(nowMs - 5_000, nowMs, 20).text).toBe('即将重置')
    expect(formatRuntimeQuotaResetCountdown(nowMs + 30_000, nowMs, 20).text).toBe('<1m 后重置')
    expect(formatRuntimeQuotaResetCountdown(nowMs + 28 * 60_000, nowMs, 60).text).toBe('28m 后重置')
    expect(
      formatRuntimeQuotaResetCountdown(nowMs + (3 * 60 + 15) * 60_000, nowMs, 60).text,
    ).toBe('3h 15m 后重置')
    expect(
      formatRuntimeQuotaResetCountdown(nowMs + (34 * 60) * 60_000, nowMs, 26).text,
    ).toBe('1d 10h 后重置')
    expect(formatRuntimeQuotaResetCountdown(nowMs + 34 * 3_600_000, nowMs, 26).title).toContain(
      '重置时间：',
    )

    expect(formatRuntimeQuotaCredits({ unlimited: true })).toBe('积分无限')
    expect(formatRuntimeQuotaCredits({ balance: '56868.07' })).toBe('积分余额 56,868.07')
    expect(
      formatRuntimeQuotaAmountTitle({
        id: 'w',
        kind: 'weekly',
        label: '周额度',
        remainingAmount: 755,
        limitAmount: 1000,
      }),
    ).toBe('剩余额度：755 / 1,000')
  })

  it('controls redundant group header visibility and formats panel subtitle', () => {
    expect(shouldRenderQuotaGroupHeader({ id: 'g', name: '', windows: [] }, 1)).toBe(false)
    expect(shouldRenderQuotaGroupHeader({ id: 'g', name: 'Codex', windows: [] }, 1)).toBe(false)
    expect(
      shouldRenderQuotaGroupHeader(
        { id: 'g', name: 'Gemini Models', description: 'Gemini 4 Neon', windows: [] },
        1,
      ),
    ).toBe(true)
    expect(shouldRenderQuotaGroupHeader({ id: 'g', name: 'Gemini Models', windows: [] }, 2)).toBe(
      true,
    )

    const sub = formatRuntimeQuotaPanelSub({
      generatedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
      ttlMs: 300_000,
      items: [
        {
          key: 'agy',
          runtimeId: 'agy',
          runtimeName: 'Antigravity',
          status: 'ok',
          groups: [],
          fetchedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
        },
      ],
    })
    expect(sub).toMatch(/^已检测 1 个订阅运行时 · 更新于 \d{2}:\d{2}$/)
  })

  it('resolves RuntimeQuotaPanel state machine across ready, loading, error, and hidden transitions', () => {
    // 1. Existing items always win so refreshing or transient errors never clear visible quotas.
    expect(resolveRuntimeQuotaPanelState({ data: SAMPLE_PAYLOAD, loading: false, error: '' })).toBe(
      'ready',
    )
    expect(resolveRuntimeQuotaPanelState({ data: SAMPLE_PAYLOAD, loading: true, error: '' })).toBe(
      'ready',
    )
    expect(
      resolveRuntimeQuotaPanelState({ data: SAMPLE_PAYLOAD, loading: false, error: '网络超时' }),
    ).toBe('ready')
    expect(
      resolveRuntimeQuotaPanelState({ data: SAMPLE_PAYLOAD, loading: true, error: '上次失败' }),
    ).toBe('ready')

    // 2. Loading wins when there are no items yet (initial cold load, empty refresh, or error retry).
    expect(resolveRuntimeQuotaPanelState({ data: null, loading: true, error: '' })).toBe('loading')
    expect(resolveRuntimeQuotaPanelState({ data: null, loading: true, error: '上次失败' })).toBe(
      'loading',
    )
    expect(resolveRuntimeQuotaPanelState({ data: EMPTY_PAYLOAD, loading: true, error: '' })).toBe(
      'loading',
    )

    // 3. Error renders inline retry state when no items exist and loading settled with non-blank error.
    expect(resolveRuntimeQuotaPanelState({ data: null, loading: false, error: '502 网关异常' })).toBe(
      'error',
    )
    expect(
      resolveRuntimeQuotaPanelState({ data: EMPTY_PAYLOAD, loading: false, error: '请求超时' }),
    ).toBe('error')

    // 4. Hidden only when settled without error and zero authenticated subscription runtimes exist.
    expect(resolveRuntimeQuotaPanelState({ data: null, loading: false, error: '' })).toBe('hidden')
    expect(resolveRuntimeQuotaPanelState({ data: null, loading: false, error: '   ' })).toBe(
      'hidden',
    )
    expect(resolveRuntimeQuotaPanelState({ data: EMPTY_PAYLOAD, loading: false, error: '' })).toBe(
      'hidden',
    )
  })

  it('maps fetch modes to explicit refresh/loading/toast plans and transport query params', async () => {
    expect(resolveRuntimeQuotaFetchPlan('enter')).toEqual({
      refresh: true,
      showLoading: true,
      toastErrorWhenCached: false,
    })
    expect(resolveRuntimeQuotaFetchPlan('manual')).toEqual({
      refresh: true,
      showLoading: true,
      toastErrorWhenCached: true,
    })
    expect(resolveRuntimeQuotaFetchPlan('background')).toEqual({
      refresh: false,
      showLoading: false,
      toastErrorWhenCached: false,
    })

    const paths: string[] = []
    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { path: string }
        paths.push(req.path)
        return { ok: true, value: { ok: true, ...SAMPLE_PAYLOAD } }
      }),
    }
    configureBridgeTransport(rpc)

    await bridgeApi.observabilityRuntimeQuotas({ refresh: true })
    await bridgeApi.observabilityRuntimeQuotas()
    expect(paths).toEqual(['/observability/runtime-quotas?refresh=1', '/observability/runtime-quotas'])
  })

  it('renders skeleton in loading state, inline retry in error state, preserves items while refreshing, and hides empty settled state', () => {
    const onRefresh = vi.fn()

    // Loading state with no data renders full panel shell + aria-busy + 2-column skeleton + disabled button
    const loadingTree = RuntimeQuotaPanel({ data: null, loading: true, onRefresh })
    expect(loadingTree).not.toBeNull()
    const loadingNodes = collectNodes(loadingTree)
    const loadingSection = loadingNodes.find((n) => n.type === 'section')
    expect(loadingSection?.props?.['aria-label']).toBe('订阅额度')
    expect(loadingSection?.props?.['aria-busy']).toBe(true)
    expect(collectText(loadingTree)).toContain('订阅额度')
    expect(collectText(loadingTree)).toContain('正在检测订阅额度…')
    expect(collectText(loadingTree)).toContain('刷新中…')
    const loadingBtn = loadingNodes.find((n) => n.type === 'Button')
    expect(loadingBtn?.props?.disabled).toBe(true)
    const skeletonGrid = loadingNodes.find((n) => n.props?.className === 'fb-obs-quota-grid')
    expect(skeletonGrid?.props?.['data-multi']).toBe('')
    expect(skeletonGrid?.props?.['aria-hidden']).toBe('true')
    expect(
      loadingNodes.filter((n) => n.props?.className === 'fb-obs-quota-runtime'),
    ).toHaveLength(2)

    // Error state with no data renders error reason and clickable retry button
    const errorTree = RuntimeQuotaPanel({
      data: null,
      loading: false,
      error: '探测服务暂不可用',
      onRefresh,
    })
    expect(errorTree).not.toBeNull()
    const errorNodes = collectNodes(errorTree)
    const errorSection = errorNodes.find((n) => n.type === 'section')
    expect(errorSection?.props?.['aria-busy']).toBeUndefined()
    expect(collectText(errorTree)).toContain('加载失败')
    expect(collectText(errorTree)).toContain('探测服务暂不可用')
    const retryBtn = errorNodes.find((n) => n.type === 'Button')
    expect(retryBtn?.props?.disabled).toBe(false)
    ;(retryBtn?.props?.onClick as () => void)()
    expect(onRefresh).toHaveBeenCalledTimes(1)

    // Ready state while refreshing preserves existing runtime items and disables button
    const refreshingReadyTree = RuntimeQuotaPanel({
      data: SAMPLE_PAYLOAD,
      loading: true,
      error: '偶发错误不覆盖已有数据',
      onRefresh,
    })
    expect(refreshingReadyTree).not.toBeNull()
    const readyText = collectText(refreshingReadyTree)
    expect(readyText).toContain('Antigravity')
    expect(readyText).toContain('82%')
    expect(readyText).toContain('刷新中…')
    expect(readyText).not.toContain('偶发错误不覆盖已有数据')

    // Settled empty list without error hides panel cleanly
    expect(
      RuntimeQuotaPanel({ data: EMPTY_PAYLOAD, loading: false, error: '', onRefresh }),
    ).toBeNull()
    expect(RuntimeQuotaPanel({ data: null, loading: false, error: '', onRefresh })).toBeNull()
  })

  it('places RuntimeQuotaPanel right under ActivityMatrixPanel, renames title to 活跃历史, and keeps skeleton CSS token-only with reduced-motion override', () => {
    const viewsDir = resolve(import.meta.dirname, '..', 'src', 'views')
    const overviewSrc = readFileSync(resolve(viewsDir, 'OverviewView.tsx'), 'utf8')
    const activitySrc = readFileSync(resolve(viewsDir, 'ActivityMatrixPanel.tsx'), 'utf8')
    const obsSrc = readFileSync(resolve(viewsDir, 'ObservabilityView.tsx'), 'utf8')

    // Layout order: ActivityMatrixPanel -> RuntimeQuotaPanel -> .fb-obs-grid-2
    const activityIdx = overviewSrc.indexOf('<ActivityMatrixPanel')
    const quotaIdx = overviewSrc.indexOf('<RuntimeQuotaPanel')
    const grid2Idx = overviewSrc.indexOf('<div className="fb-obs-grid-2">')
    expect(activityIdx).toBeGreaterThan(-1)
    expect(quotaIdx).toBeGreaterThan(activityIdx)
    expect(grid2Idx).toBeGreaterThan(quotaIdx)

    // Title & copy migrated from 活跃节律 to 活跃历史 with zero leftover
    expect(activitySrc).toContain('>活跃历史<')
    expect(activitySrc).toContain('label="活跃历史视图切换"')
    expect(activitySrc).toContain('正在加载活跃历史…')
    expect(activitySrc).not.toContain('活跃节律')

    // ObservabilityView initializes runtimeQuotasLoading=true and triggers active enter refresh in dedicated overview effect
    expect(obsSrc).toContain('useState(true)')
    expect(obsSrc).toContain("void loadRuntimeQuotas('enter')")

    // Skeleton CSS rules are present, use zero hardcoded color literals, and place reduced-motion override after animation rules
    const appended: Array<{ id?: string; textContent?: string }> = []
    vi.stubGlobal('document', {
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      head: {
        appendChild: (node: { id?: string; textContent?: string }) => {
          appended.push(node)
          return node
        },
      },
    })
    ensureLarkUiStyles()
    const css = appended[0]?.textContent ?? ''
    const skeletonStart = css.indexOf('@keyframes fb-obs-quota-breathe')
    expect(skeletonStart).toBeGreaterThan(-1)
    const skeletonSlice = css.slice(skeletonStart, css.indexOf('@media (max-width: 960px)'))
    expect(skeletonSlice).toContain('.fb-obs-quota-skeleton-bar')
    expect(skeletonSlice).toContain('.fb-obs-quota-skeleton-track')
    expect(skeletonSlice).toContain('var(--dsw-')
    expect(skeletonSlice).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/)
    const animDeclIdx = skeletonSlice.indexOf('animation: fb-obs-quota-breathe')
    const reducedMotionIdx = skeletonSlice.indexOf('@media (prefers-reduced-motion: reduce)')
    expect(reducedMotionIdx).toBeGreaterThan(animDeclIdx)
  })
})
