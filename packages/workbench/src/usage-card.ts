import type {
  RuntimeQuotaWindow,
  RuntimeQuotaWindowKind,
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotasPayload,
} from './runtime-catalog.js'

const MAX_ACCOUNTS = 8
const WINDOW_LABELS = new Map<RuntimeQuotaWindowKind, string>([
  ['five_hour', '5 小时'],
  ['weekly', '周额度'],
  ['daily', '日额度'],
  ['monthly', '月额度'],
  ['other', '其他额度'],
])
const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

function timestamp(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0 || ms > 8.64e15) return ''
  return clock.format(ms)
}

function remaining(window: RuntimeQuotaWindow): number | undefined {
  if (window.disabled) return undefined
  const { remainingPct, remainingAmount, limitAmount } = window
  if (typeof remainingPct === 'number' && remainingPct >= 0 && remainingPct <= 100) return remainingPct
  if (
    typeof remainingAmount === 'number' && typeof limitAmount === 'number' &&
    Number.isFinite(limitAmount) && limitAmount > 0 && remainingAmount >= 0 && remainingAmount <= limitAmount
  ) {
    return (remainingAmount / limitAmount) * 100
  }
  return undefined
}

interface WindowSummary {
  readonly window: RuntimeQuotaWindow
  readonly pct?: number
  count: number
}

function formatWindow(label: string, summary: WindowSummary): string {
  const { window, pct, count } = summary
  if (window.disabled) return `${label} · 已停用`
  const reset = timestamp(window.resetsAtMs)
  let value = '剩余未知'
  if (pct !== undefined) {
    value = pct > 0 && pct < 0.1 ? '剩余不足 0.1%' : `剩余 **${Math.round(pct * 10) / 10}%**`
  }
  const scope = count > 1 && pct !== undefined ? '最低' : ''
  return `${label}　${scope}${value}${reset ? ` · ${reset.slice(0, -3)} 重置` : ''}`
}

// Group and window names can include account details. Only use the public window kind.
function quotaLines(item: RuntimeSubscriptionQuotaItem): string[] {
  const summaries = new Map<RuntimeQuotaWindowKind, WindowSummary>()
  for (const group of item.groups) {
    for (const window of group.windows) {
      if (!WINDOW_LABELS.has(window.kind)) continue
      const prev = summaries.get(window.kind)
      const pct = remaining(window)
      if (!prev || (prev.window.disabled && !window.disabled) || (pct ?? Infinity) < (prev.pct ?? Infinity)) {
        summaries.set(window.kind, { window, pct, count: (prev?.count ?? 0) + 1 })
      } else {
        prev.count++
      }
    }
  }
  const lines: string[] = []
  for (const [kind, label] of WINDOW_LABELS) {
    const summary = summaries.get(kind)
    if (summary) lines.push(formatWindow(label, summary))
  }
  const balance = item.credits?.balance
  if (item.credits?.unlimited === true) lines.push('积分不限量')
  else if (typeof balance === 'string' && /^\d{1,8}(?:\.\d{1,2})?$/.test(balance)) {
    lines.push(`剩余积分 **${balance}**`)
  }
  return lines.length ? lines : ['暂无可用读数']
}

function accountLines(item: RuntimeSubscriptionQuotaItem, label: string): string {
  const failed = item.status !== 'ok'
  const state = failed ? '查询失败' : item.stale ? '刷新失败，显示过期缓存' : ''
  const badge = item.refreshing ? (failed ? '上次查询失败，更新中' : '缓存 · 更新中') : state
  const lines = [`**${label}**${badge ? `　${badge}` : ''}`]
  if (!failed) lines.push(...quotaLines(item))
  const time = timestamp(item.fetchedAtMs)
  if (time) lines.push(`<font color='grey'>${failed ? '查询于' : 'CLI 返回'} ${time}</font>`)
  return lines.join('\n')
}

type UsageResult = RuntimeSubscriptionQuotasPayload | 'error' | 'timeout' | 'cancelled' | 'invalidated'

function publicName(item: RuntimeSubscriptionQuotaItem): string | undefined {
  const name = item.publicRuntimeName
  return typeof name === 'string' && name.length <= 24 && /^[A-Za-z]+(?: [A-Za-z]+)?$/.test(name)
    ? name
    : undefined
}

function usageContent(result: UsageResult): string[] {
  if (result === 'cancelled') return ['本次查询已取消。']
  if (result === 'timeout') return ['查询超时，请稍后重试 /usage。']
  if (result === 'error') return ['暂时无法查询订阅额度，请稍后重试 /usage。']
  if (result === 'invalidated' || result.invalidated) return ['本次查询已失效，请重新发送 /usage。']
  if (!result.items.length) return [result.nextCursor ? '正在查询订阅额度…' : '暂无可查询的订阅额度。']

  const visible = result.items.slice(0, MAX_ACCOUNTS)
  const names = visible.map(publicName)
  const sections = visible.map((item, index) => {
    const name = names[index]
    if (!name) return accountLines(item, `运行时 ${index + 1}`)
    if (names.indexOf(name) === names.lastIndexOf(name)) return accountLines(item, name)
    const number = names.slice(0, index + 1).filter(n => n === name).length
    return accountLines(item, `${name} · 账号 ${number}`)
  })
  if (result.items.length > visible.length) {
    sections.push(`另有 ${result.items.length - visible.length} 项，请在观测枢查看全部额度。`)
  }
  return sections
}

export function buildUsageCard(result: UsageResult): Record<string, unknown> {
  let title = '订阅额度'
  if (typeof result !== 'string' && !result.invalidated) {
    if (result.nextCursor) title += ' · 更新中'
    else if (result.cached) title += ' · 缓存'
  }
  const elements: Record<string, unknown>[] = []
  for (const content of usageContent(result)) {
    if (elements.length) elements.push({ tag: 'hr' })
    elements.push({ tag: 'markdown', content })
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', enable_forward: false },
    header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
    body: { elements },
  }
}
