import { describe, expect, it } from 'vitest'
import {
  formatRuntimeQuotaAmountTitle,
  formatRuntimeQuotaCredits,
  formatRuntimeQuotaPanelSub,
  formatRuntimeQuotaPct,
  formatRuntimeQuotaResetCountdown,
  resolveRuntimeQuotaTone,
  shouldRenderQuotaGroupHeader,
  sortRuntimeQuotaWindows,
} from '../src/views/runtime-quota-model.js'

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
})
