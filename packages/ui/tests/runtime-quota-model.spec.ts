import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({
    children,
    disabled,
    onClick,
  }: {
    children?: ReactNode
    disabled?: boolean
    onClick?: () => void
  }) => createElement('button', { type: 'button', disabled, onClick, 'data-mock': 'Button' }, children),
  IconCloseOutlineRegular: () => createElement('span', { 'data-mock': 'IconClose' }),
  IconRefreshOutlineRegular: () => createElement('span', { 'data-mock': 'IconRefresh' }),
  Tag: ({ children }: { children?: ReactNode }) =>
    createElement('span', { 'data-mock': 'Tag' }, children),
  useDismissOnOutsidePointer: () => undefined,
  usePointerGrace: () => ({ arm: () => undefined, cancel: () => undefined }),
}))

import { bridgeApi, configureBridgeTransport, type BridgeConnectionRpcLike } from '../src/api.js'
import { ensureLarkUiStyles } from '../src/styles.js'
import type {
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotasPayload,
} from '../src/types.js'
import { QuotaPopoverContent, RuntimeQuotaPanel } from '../src/views/RuntimeQuotaPanel.js'
import {
  INITIAL_QUOTA_POPOVER_STATE,
  computeQuotaPopoverPosition,
  formatRuntimeQuotaAmountTitle,
  formatRuntimeQuotaCredits,
  formatRuntimeQuotaPanelSub,
  formatRuntimeQuotaPct,
  formatRuntimeQuotaResetCountdown,
  reduceQuotaPopoverState,
  resolveRuntimeQuotaFetchPlan,
  resolveRuntimeQuotaPanelState,
  resolveRuntimeQuotaTone,
  shouldRenderQuotaGroupHeader,
  sortRuntimeQuotaWindows,
  summarizeRuntimeQuotaItem,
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

function makeItem(
  overrides: Partial<RuntimeSubscriptionQuotaItem> & Pick<RuntimeSubscriptionQuotaItem, 'key'>,
): RuntimeSubscriptionQuotaItem {
  return {
    runtimeId: overrides.key,
    runtimeName: 'Runtime',
    status: 'ok',
    groups: [],
    fetchedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
    ...overrides,
  }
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
      formatRuntimeQuotaResetCountdown(nowMs + 34 * 60 * 60_000, nowMs, 26).text,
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
      items: [makeItem({ key: 'agy', runtimeName: 'Antigravity' })],
    })
    expect(sub).toMatch(/^已检测 1 个订阅运行时 · 更新于 \d{2}:\d{2}$/)
  })

  it('summarizes runtime quota items with bottleneck priority, deterministic tie-breaking, and multi-group labels', () => {
    // 1. Bottleneck window (lowest remainingPct) wins even if in a later group
    const bottleneck = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'trae',
        runtimeName: 'TRAE',
        groups: [
          {
            id: 'base',
            name: '基础额度',
            windows: [{ id: 'w', kind: 'weekly', label: '周额度', remainingPct: 88 }],
          },
          {
            id: 'soft',
            name: '每日模型软额度',
            windows: [
              { id: 'd1', kind: 'daily', label: '日额度 · model_a', remainingPct: 60 },
              { id: 'd2', kind: 'daily', label: '日额度 · model_b', remainingPct: 12 },
            ],
          },
        ],
      }),
    )
    expect(bottleneck.kind).toBe('window')
    expect(bottleneck.totalWindows).toBe(3)
    expect(bottleneck.remainingPct).toBe(12)
    expect(bottleneck.tone).toBe('bad')
    // Already contains '·' so group name is not duplicated
    expect(bottleneck.primaryLabel).toBe('日额度 · model_b')

    // 2. Equal remainingPct breaks tie by earlier groupIndex first (group 0 beats group 1)
    const tieGroup = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'agy',
        runtimeName: 'Antigravity',
        groups: [
          {
            id: 'g0',
            name: 'Gemini Models',
            windows: [{ id: 'w0', kind: 'weekly', label: '周额度', remainingPct: 100 }],
          },
          {
            id: 'g1',
            name: 'Claude Models',
            windows: [{ id: 'w1', kind: 'five_hour', label: '5 小时窗口', remainingPct: 100 }],
          },
        ],
      }),
    )
    expect(tieGroup.kind).toBe('window')
    expect(tieGroup.primaryWindow?.id).toBe('w0')
    expect(tieGroup.primaryLabel).toBe('Gemini Models · 周额度')

    // 3. Equal remainingPct & groupIndex breaks tie by WINDOW_SORT_ORDER (five_hour < weekly < daily)
    const tieKind = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'claude',
        runtimeName: 'Claude Code',
        groups: [
          {
            id: 'primary',
            name: '通用',
            windows: [
              { id: 'w', kind: 'weekly', label: '周额度', remainingPct: 75, resetsAtMs: 1_000 },
              { id: '5h', kind: 'five_hour', label: '5 小时窗口', remainingPct: 75, resetsAtMs: 9_000 },
            ],
          },
        ],
      }),
    )
    expect(tieKind.primaryWindow?.id).toBe('5h')
    // Single group does not prepend group name
    expect(tieKind.primaryLabel).toBe('5 小时窗口')

    // 4. Equal remainingPct, groupIndex, & kind breaks tie by earlier resetsAtMs, then original order
    const tieReset = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'multi-daily',
        groups: [
          {
            id: 'g',
            name: '组',
            windows: [
              { id: 'no-reset', kind: 'daily', label: '日额度 A', remainingPct: 50 },
              { id: 'later', kind: 'daily', label: '日额度 B', remainingPct: 50, resetsAtMs: 5_000 },
              { id: 'earlier', kind: 'daily', label: '日额度 C', remainingPct: 50, resetsAtMs: 2_000 },
              { id: 'earlier-dup', kind: 'daily', label: '日额度 D', remainingPct: 50, resetsAtMs: 2_000 },
            ],
          },
        ],
      }),
    )
    expect(tieReset.primaryWindow?.id).toBe('earlier')
  })

  it('handles special fallback summary states: error, credits-only, disabled-only, and mixed disabled counts', () => {
    const errSummary = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'err',
        status: 'error',
        error: '认证令牌已过期',
        groups: [],
      }),
    )
    expect(errSummary).toMatchObject({
      kind: 'error',
      totalWindows: 0,
      primaryLabel: '获取失败',
      errorText: '认证令牌已过期',
    })

    const creditsSummary = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'credits-only',
        credits: { balance: '56868.07' },
        groups: [
          {
            id: 'g',
            name: 'Default',
            windows: [{ id: 'w', kind: 'monthly', label: '月额度', disabled: true }],
          },
        ],
      }),
    )
    expect(creditsSummary).toMatchObject({
      kind: 'credits',
      totalWindows: 1,
      primaryLabel: '积分余额 56,868.07',
      creditsText: '积分余额 56,868.07',
    })

    const disabledSummary = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'disabled-only',
        groups: [
          {
            id: 'g',
            name: 'Default',
            windows: [
              { id: 'w1', kind: 'five_hour', label: '5 小时窗口', disabled: true },
              { id: 'w2', kind: 'weekly', label: '周额度', disabled: true },
            ],
          },
        ],
      }),
    )
    expect(disabledSummary).toMatchObject({
      kind: 'disabled',
      totalWindows: 2,
      primaryLabel: '未启用',
    })

    // Mixed enabled + disabled ignores disabled for primary selection while keeping full window count
    const mixed = summarizeRuntimeQuotaItem(
      makeItem({
        key: 'mixed',
        groups: [
          {
            id: 'g',
            name: 'Default',
            windows: [
              { id: 'd', kind: 'five_hour', label: '禁用窗', remainingPct: 0, disabled: true },
              { id: 'a', kind: 'weekly', label: '周额度', remainingPct: 38 },
            ],
          },
        ],
      }),
    )
    expect(mixed.kind).toBe('window')
    expect(mixed.totalWindows).toBe(2)
    expect(mixed.primaryWindow?.id).toBe('a')
    expect(mixed.tone).toBe('warn')
  })

  it('transitions quota popover state machine cleanly across hover, pin, dismiss, and refresh sync', () => {
    // Hover open & warm switch
    let state = reduceQuotaPopoverState(INITIAL_QUOTA_POPOVER_STATE, {
      type: 'hover_open',
      key: 'agy',
    })
    expect(state).toEqual({ activeKey: 'agy', pinned: false })

    state = reduceQuotaPopoverState(state, { type: 'hover_open', key: 'trae' })
    expect(state).toEqual({ activeKey: 'trae', pinned: false })

    // Hover close ignores stale key and closes matching key
    expect(reduceQuotaPopoverState(state, { type: 'hover_close', key: 'agy' })).toBe(state)
    const closed = reduceQuotaPopoverState(state, { type: 'hover_close', key: 'trae' })
    expect(closed).toEqual(INITIAL_QUOTA_POPOVER_STATE)

    // Clicking a hover-open tile pins it instead of closing
    const pinned = reduceQuotaPopoverState(state, { type: 'toggle_pin', key: 'trae' })
    expect(pinned).toEqual({ activeKey: 'trae', pinned: true })

    // Hovering or leaving other tiles never steals or closes a pinned popover
    expect(reduceQuotaPopoverState(pinned, { type: 'hover_open', key: 'codex' })).toBe(pinned)
    expect(reduceQuotaPopoverState(pinned, { type: 'hover_close', key: 'trae' })).toBe(pinned)

    // Clicking another tile switches pin directly; clicking the same pinned tile closes it
    const switchedPin = reduceQuotaPopoverState(pinned, { type: 'toggle_pin', key: 'codex' })
    expect(switchedPin).toEqual({ activeKey: 'codex', pinned: true })
    expect(reduceQuotaPopoverState(switchedPin, { type: 'toggle_pin', key: 'codex' })).toEqual(
      INITIAL_QUOTA_POPOVER_STATE,
    )

    // Dismiss closes unconditionally from either hover or pinned
    expect(reduceQuotaPopoverState(switchedPin, { type: 'dismiss' })).toEqual(
      INITIAL_QUOTA_POPOVER_STATE,
    )
    expect(reduceQuotaPopoverState(INITIAL_QUOTA_POPOVER_STATE, { type: 'dismiss' })).toBe(
      INITIAL_QUOTA_POPOVER_STATE,
    )

    // Data refresh sync keeps active popover open when key persists, and closes when removed
    expect(
      reduceQuotaPopoverState(switchedPin, { type: 'sync_items', validKeys: ['agy', 'codex'] }),
    ).toBe(switchedPin)
    expect(
      reduceQuotaPopoverState(switchedPin, { type: 'sync_items', validKeys: ['agy', 'trae'] }),
    ).toEqual(INITIAL_QUOTA_POPOVER_STATE)
  })

  it('computes viewport-clamped popover positions with right-edge alignment and vertical flipping', () => {
    // 1. Standard left-aligned placement below a first-column card
    const leftBelow = computeQuotaPopoverPosition({
      anchorRect: { top: 300, bottom: 376, left: 48, right: 348, width: 300, height: 76 },
      popoverWidth: 400,
      popoverHeight: 280,
      viewportWidth: 1440,
      viewportHeight: 900,
    })
    expect(leftBelow).toEqual({
      left: 48,
      top: 384,
      width: 400,
      maxHeight: 460,
      placement: 'bottom',
    })

    // 2. Fourth-column card near viewport right edge aligns to card right edge without overflowing
    const rightBelow = computeQuotaPopoverPosition({
      anchorRect: { top: 300, bottom: 376, left: 1092, right: 1392, width: 300, height: 76 },
      popoverWidth: 400,
      popoverHeight: 280,
      viewportWidth: 1440,
      viewportHeight: 900,
    })
    expect(rightBelow.left).toBe(992)
    expect(rightBelow.left + rightBelow.width).toBeLessThanOrEqual(1440 - 12)
    expect(rightBelow.placement).toBe('bottom')

    // 3. Anchor near bottom edge flips cleanly above when space above exceeds space below
    const flippedTop = computeQuotaPopoverPosition({
      anchorRect: { top: 720, bottom: 796, left: 48, right: 348, width: 300, height: 76 },
      popoverWidth: 400,
      popoverHeight: 320,
      viewportWidth: 1440,
      viewportHeight: 900,
    })
    expect(flippedTop.placement).toBe('top')
    expect(flippedTop.top).toBe(720 - 8 - 320)
    expect(flippedTop.maxHeight).toBe(460)

    // 4. Tall popover near bottom clamps height to maxHeight (460) for internal scrolling
    const tallTop = computeQuotaPopoverPosition({
      anchorRect: { top: 720, bottom: 796, left: 48, right: 348, width: 300, height: 76 },
      popoverWidth: 400,
      popoverHeight: 620,
      viewportWidth: 1440,
      viewportHeight: 900,
    })
    expect(tallTop.placement).toBe('top')
    expect(tallTop.maxHeight).toBe(460)
    expect(tallTop.top).toBe(720 - 8 - 460)

    // 5. Narrow mobile viewport clamps width cleanly inside margins
    const narrow = computeQuotaPopoverPosition({
      anchorRect: { top: 180, bottom: 256, left: 16, right: 344, width: 328, height: 76 },
      popoverWidth: 400,
      popoverHeight: 240,
      viewportWidth: 360,
      viewportHeight: 740,
    })
    expect(narrow.width).toBe(336)
    expect(narrow.left).toBe(12)
    expect(narrow.left + narrow.width).toBeLessThanOrEqual(360 - 12)
  })

  it('resolves RuntimeQuotaPanel state machine across ready, loading, error, and hidden transitions', () => {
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

    expect(resolveRuntimeQuotaPanelState({ data: null, loading: true, error: '' })).toBe('loading')
    expect(resolveRuntimeQuotaPanelState({ data: null, loading: true, error: '上次失败' })).toBe(
      'loading',
    )
    expect(resolveRuntimeQuotaPanelState({ data: EMPTY_PAYLOAD, loading: true, error: '' })).toBe(
      'loading',
    )

    expect(resolveRuntimeQuotaPanelState({ data: null, loading: false, error: '502 网关异常' })).toBe(
      'error',
    )
    expect(
      resolveRuntimeQuotaPanelState({ data: EMPTY_PAYLOAD, loading: false, error: '请求超时' }),
    ).toBe('error')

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

  it('renders 4-column compact skeleton, error retry, compact summary tiles, and full popover content', () => {
    const onRefresh = vi.fn()

    // 1. Loading state renders 4 single-bar compact skeleton tiles with aria-busy
    const loadingHtml = renderToStaticMarkup(
      createElement(RuntimeQuotaPanel, { data: null, loading: true, onRefresh }),
    )
    expect(loadingHtml).toContain('aria-label="订阅额度"')
    expect(loadingHtml).toContain('aria-busy="true"')
    expect(loadingHtml).toContain('正在检测订阅额度…')
    expect(loadingHtml).toContain('刷新中…')
    expect(loadingHtml.match(/fb-obs-quota-tile-skeleton/g)).toHaveLength(4)
    expect(loadingHtml.match(/fb-obs-quota-skeleton-track/g)).toHaveLength(4)
    expect(loadingHtml).not.toContain('data-multi')
    expect(loadingHtml).not.toContain('fb-obs-quota-runtime')

    // 2. Error state with no data renders inline retry message and enabled button
    const errorHtml = renderToStaticMarkup(
      createElement(RuntimeQuotaPanel, {
        data: null,
        loading: false,
        error: '探测服务暂不可用',
        onRefresh,
      }),
    )
    expect(errorHtml).not.toContain('aria-busy="true"')
    expect(errorHtml).toContain('加载失败')
    expect(errorHtml).toContain('探测服务暂不可用')
    expect(errorHtml).not.toContain('disabled=""')

    // 3. Ready state renders compact 4-column tiles showing bottleneck summary only (not full group descriptions)
    const multiPayload: RuntimeSubscriptionQuotasPayload = {
      generatedAtMs: Date.UTC(2026, 11, 11, 12, 10, 0),
      ttlMs: 300_000,
      items: [
        makeItem({
          key: 'agy',
          runtimeName: 'Antigravity',
          profileName: 'work',
          planName: 'Pro',
          stale: true,
          error: '上游限流，已回退缓存',
          groups: [
            {
              id: 'gemini',
              name: 'Gemini Models',
              description: 'Gemini 4 Neon, Gemini 4 Flash',
              windows: [
                { id: 'w1', kind: 'weekly', label: '周额度', remainingPct: 92 },
                { id: 'w2', kind: 'five_hour', label: '5 小时窗口', remainingPct: 35 },
              ],
            },
            {
              id: 'claude',
              name: 'Claude Models',
              description: 'Claude Sonnet / Opus',
              windows: [{ id: 'w3', kind: 'weekly', label: '周额度', remainingPct: 100 }],
            },
          ],
        }),
        makeItem({
          key: 'credits-rt',
          runtimeName: 'CreditsOnly',
          credits: { balance: '12500.5' },
          groups: [],
        }),
        makeItem({
          key: 'err-rt',
          runtimeName: 'BrokenRT',
          status: 'error',
          error: '凭据失效',
          groups: [],
        }),
        makeItem({
          key: 'disabled-rt',
          runtimeName: 'DisabledRT',
          groups: [
            {
              id: 'g',
              name: 'Default',
              windows: [{ id: 'd', kind: 'weekly', label: '周额度', disabled: true }],
            },
          ],
        }),
      ],
    }

    const readyHtml = renderToStaticMarkup(
      createElement(RuntimeQuotaPanel, {
        data: multiPayload,
        loading: true,
        error: '偶发错误不覆盖已有数据',
        onRefresh,
      }),
    )
    expect(readyHtml.match(/class="fb-obs-quota-tile"/g)).toHaveLength(4)
    expect(readyHtml).toContain('aria-haspopup="dialog"')
    expect(readyHtml).toContain('Antigravity')
    expect(readyHtml).toContain('· work')
    expect(readyHtml).toContain('3 项')
    expect(readyHtml).toContain('缓存')
    expect(readyHtml).toContain('35%')
    expect(readyHtml).toContain('Gemini Models · 5 小时窗口')
    expect(readyHtml).toContain('积分余额 12,500.5')
    expect(readyHtml).toContain('获取失败')
    expect(readyHtml).toContain('未启用')
    // Full group descriptions stay inside the secondary popover, not on the compact tile surface
    expect(readyHtml).not.toContain('Gemini 4 Neon, Gemini 4 Flash')
    expect(readyHtml).not.toContain('Claude Sonnet / Opus')
    expect(readyHtml).not.toContain('偶发错误不覆盖已有数据')

    // 4. Popover content renders full groups, model descriptions, plan tag, stale note, close button, and clock
    const popoverHtml = renderToStaticMarkup(
      createElement(QuotaPopoverContent, {
        item: multiPayload.items[0]!,
        pinned: true,
        nowMs: Date.UTC(2026, 11, 11, 12, 15, 0),
        onDismiss: () => undefined,
      }),
    )
    expect(popoverHtml).toContain('Pro')
    expect(popoverHtml).toContain('已缓存')
    expect(popoverHtml).toContain('上游限流，已回退缓存')
    expect(popoverHtml).toContain('Gemini 4 Neon, Gemini 4 Flash')
    expect(popoverHtml).toContain('Claude Sonnet / Opus')
    expect(popoverHtml).toContain('92%')
    expect(popoverHtml).toContain('35%')
    expect(popoverHtml).toContain('100%')
    expect(popoverHtml).toContain('aria-label="关闭详情"')
    expect(popoverHtml).toMatch(/快照更新于 \d{2}:\d{2}/)

    // 5. Settled empty list without error hides panel cleanly
    expect(
      renderToStaticMarkup(
        createElement(RuntimeQuotaPanel, { data: EMPTY_PAYLOAD, loading: false, error: '', onRefresh }),
      ),
    ).toBe('')
    expect(
      renderToStaticMarkup(
        createElement(RuntimeQuotaPanel, { data: null, loading: false, error: '', onRefresh }),
      ),
    ).toBe('')
  })

  it('places RuntimeQuotaPanel right under ActivityMatrixPanel and keeps quota CSS token-only, 4-column responsive, and free of legacy 2-column rules', () => {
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

    const quotaStart = css.indexOf('/* Runtime subscription quotas panel')
    expect(quotaStart).toBeGreaterThan(-1)
    const quotaSlice = css.slice(quotaStart, css.indexOf('/* Collaboration teams', quotaStart))

    // Responsive 4 -> 2 -> 1 grid, popover portal surface, zero hardcoded color literals
    expect(quotaSlice).toContain('grid-template-columns: repeat(4, minmax(0, 1fr))')
    expect(quotaSlice).toContain('@media (max-width: 960px)')
    expect(quotaSlice).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))')
    expect(quotaSlice).toContain('@media (max-width: 720px)')
    expect(quotaSlice).toContain('.fb-obs-quota-popover')
    expect(quotaSlice).toContain('z-index: 100')
    expect(quotaSlice).toContain('.fb-obs-quota-skeleton-bar')
    expect(quotaSlice).toContain('.fb-obs-quota-skeleton-track')
    expect(quotaSlice).toContain('var(--dsw-')
    expect(quotaSlice).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/)

    // Reduced-motion override appears after animation declarations
    const animDeclIdx = quotaSlice.indexOf('animation: fb-obs-quota-breathe')
    const reducedMotionIdx = quotaSlice.indexOf('@media (prefers-reduced-motion: reduce)')
    expect(animDeclIdx).toBeGreaterThan(-1)
    expect(reducedMotionIdx).toBeGreaterThan(animDeclIdx)

    // Box-sizing & flex-shrink regressions:
    // 1) Both `.fb-obs-quota-tile` (shared by <button> and skeleton <div>) and `.fb-obs-quota-popover`
    //    must enforce border-box so skeleton tiles never inflate by +24px width / +20px height.
    const tileRule = quotaSlice.match(/\.fb-obs-quota-tile\s*\{([^}]*)\}/)?.[1] ?? ''
    const popoverRule = quotaSlice.match(/\.fb-obs-quota-popover\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(tileRule).toContain('box-sizing: border-box;')
    expect(popoverRule).toContain('box-sizing: border-box;')

    // 2) Secondary profile suffix must shrink aggressively before the primary runtime name truncates.
    const rtNameRule = quotaSlice.match(/\.fb-obs-quota-rt-name\s*\{([^}]*)\}/)?.[1] ?? ''
    const profileRule = quotaSlice.match(/\.fb-obs-quota-profile\s*\{([^}]*)\}/)?.[1] ?? ''
    const rtNameShrink = Number(rtNameRule.match(/flex:\s*0\s+(\d+)\s+auto/)?.[1] ?? '0')
    const profileShrink = Number(profileRule.match(/flex:\s*0\s+(\d+)\s+auto/)?.[1] ?? '0')
    expect(rtNameRule).toContain('min-width: 0;')
    expect(profileRule).toContain('min-width: 0;')
    expect(rtNameShrink).toBeGreaterThan(0)
    expect(profileShrink).toBeGreaterThanOrEqual(rtNameShrink * 100)

    // Dead legacy 2-column selectors are completely removed
    expect(css).not.toContain('.fb-obs-quota-grid[data-multi]')
    expect(css).not.toContain('.fb-obs-quota-groups[data-split]')
    expect(css).not.toContain('.fb-obs-quota-runtime')
  })
})
