import { describe, expect, it } from 'vitest'
import type {
  RuntimeQuotaWindow,
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotasPayload,
} from '../src/runtime-catalog.js'
import { buildUsageCard } from '../src/usage-card.js'

const sampled = new Date(2026, 11, 31, 23, 45, 16).getTime()
const reset = new Date(2027, 0, 1, 0, 15, 0).getTime()

function quota(kind: RuntimeQuotaWindow['kind'], remainingPct?: number): RuntimeQuotaWindow {
  return { id: 'private-window', kind, label: 'private-label', remainingPct }
}

function item(overrides: Partial<RuntimeSubscriptionQuotaItem> = {}): RuntimeSubscriptionQuotaItem {
  return {
    key: 'private-slot',
    runtimeId: 'private-id',
    runtimeName: 'private-runtime',
    publicRuntimeName: 'Example',
    profileId: 'private-profile',
    profileName: 'private-name',
    planName: 'private-plan',
    status: 'ok',
    fetchedAtMs: sampled,
    groups: [{ id: 'private-group', name: 'private-group-name', windows: [quota('weekly', 42)] }],
    ...overrides,
  }
}

function snapshot(...items: RuntimeSubscriptionQuotaItem[]): RuntimeSubscriptionQuotasPayload {
  return { generatedAtMs: sampled + 120_000, ttlMs: 300_000, items }
}

describe('private subscription quota card', () => {
  it('shows the lowest available reading per window, its own reset time and original CLI return time', () => {
    const data = snapshot(item({ groups: [
      { id: 'a', name: 'A', windows: [quota('weekly', 76), quota('five_hour', 15.25)] },
      { id: 'b', name: 'B', windows: [{ ...quota('weekly', 0), resetsAtMs: reset }] },
    ] }))
    const card = buildUsageCard({ ...data, cached: true })
    expect(card).toMatchObject({
      schema: '2.0',
      config: { update_multi: true, enable_forward: false },
      header: { title: { tag: 'plain_text', content: '订阅额度 · 缓存' } },
    })
    const text = JSON.stringify(card)
    expect(text).toContain('Example')
    expect(text).toMatch(/5 小时.*15\.3%.*周额度.*最低.*0%.*01\/01 00:15 重置/)
    expect(text).not.toContain('76%')
    expect(text).toContain('CLI 返回 12/31 23:45:16')
    expect(text).not.toContain('23:47:16')
  })

  it('distinguishes previous and new results without changing visible content on a heartbeat', () => {
    const data = {
      ...snapshot(item({ refreshing: true }), item({ key: 'private-alt', publicRuntimeName: 'Other' })),
      nextCursor: 'private-next',
    }
    const card = buildUsageCard(data)
    const text = JSON.stringify(card)
    expect(text).toContain('订阅额度 · 更新中')
    expect(text).toMatch(/Example.*缓存 · 更新中.*42%/)
    expect(text).not.toMatch(/Other.*更新中/)
    expect(buildUsageCard({ ...data, generatedAtMs: reset, nextCursor: 'private-later' })).toEqual(card)
    expect(buildUsageCard({ ...data, nextCursor: undefined })).not.toEqual(card)
  })

  it('reports stale data and errors separately without showing percentages from a failed response', () => {
    const text = JSON.stringify(buildUsageCard(snapshot(
      item({ stale: true, error: 'private error' }),
      item({ key: 'private-other', status: 'error', error: 'private exception' }),
    )))
    expect(text).toMatch(/Example · 账号 1.*过期缓存.*42%.*Example · 账号 2.*查询失败/)
    expect(text.match(/42%/g)).toHaveLength(1)
    expect(text).not.toContain('private')
  })

  it('never turns unknown or disabled windows into a zero, and derives percentages only from valid amounts', () => {
    const text = JSON.stringify(buildUsageCard(snapshot(item({ groups: [{
      id: 'g', name: 'G', windows: [
        { ...quota('daily', 0), disabled: true },
        { ...quota('weekly', Number.NaN), resetsAtMs: Infinity },
        { ...quota('monthly'), remainingAmount: 1, limitAmount: 4 },
        quota('other', 0.01),
        quota('five_hour', -1),
      ],
    }] }))))
    expect(text).toMatch(/日额度.*已停用/)
    expect(text).toMatch(/周额度.*剩余未知/)
    expect(text).toContain('25%')
    expect(text).toContain('不足 0.1%')
    expect(text).not.toMatch(/\b0%|NaN|Infinity|Invalid Date/)
  })

  it('shows safe credits without accepting free-form balance text', () => {
    const credits = (balance: string) => JSON.stringify(buildUsageCard(snapshot(item({
      groups: [], credits: { balance },
    }))))
    expect(credits('12.50')).toContain('12.50')
    expect(credits('0')).toContain('剩余积分 **0**')
    expect(credits('9'.repeat(12))).not.toContain('9'.repeat(12))
    expect(credits('2 [private](https://example.com)')).toContain('暂无可用读数')
  })

  it('does not echo arbitrary runtime, profile, group, diagnostic, cursor, or account fields', () => {
    const injected = '<at id=all></at> [private](https://example.com)'
    const items = [undefined, injected, 'Private'.repeat(32), 'private@example.com', 'private/name', 'private_id']
      .map(publicRuntimeName => item({
        publicRuntimeName, error: injected, credits: { balance: injected },
        groups: [{ id: 'private', name: injected, description: injected, windows: [quota('weekly', 42)] }],
      }))
    const text = JSON.stringify(buildUsageCard({ ...snapshot(...items), nextCursor: injected }))
    expect(text).toContain('运行时 1')
    expect(text).toContain('运行时 6')
    expect(text).not.toMatch(/private|example\.com|<at/i)
  })

  it('clears invalidated results and distinguishes empty, pending, timeout, failure and cancellation', () => {
    const invalidated = buildUsageCard({ ...snapshot(item()), nextCursor: 'next', invalidated: true })
    expect(JSON.stringify(invalidated)).toContain('查询已失效')
    expect(JSON.stringify(invalidated)).not.toMatch(/42%|Example|更新中/)
    expect(JSON.stringify(buildUsageCard(snapshot()))).toContain('暂无可查询')
    expect(JSON.stringify(buildUsageCard({ ...snapshot(), nextCursor: 'next' }))).toContain('正在查询')
    for (const [failure, message] of [
      ['timeout', '查询超时'], ['error', '无法查询'], ['cancelled', '查询已取消'],
    ] as const) {
      const card = buildUsageCard(failure)
      expect(card).toMatchObject({ config: { enable_forward: false } })
      expect(JSON.stringify(card)).toContain(message)
    }
  })

  it('bounds output even for a large catalog with repeated windows and a long diagnostic', () => {
    const windows = Array.from({ length: 1000 }, () => quota('weekly', 24))
    const data = snapshot(...Array.from({ length: 200 }, () => item({
      error: 'private'.repeat(1000), groups: [{ id: 'private', name: 'private', windows }],
    })))
    const text = JSON.stringify(buildUsageCard(data))
    expect(Buffer.byteLength(text)).toBeLessThan(10_000)
    expect(text.match(/24%/g)).toHaveLength(8)
    expect(text).toContain('另有 192 项')
    expect(text).not.toContain('private')
  })
})
