import { redactSecretsAndPii } from './cards.js'
import {
  formatCardReplyFooterMarkdown,
  resolveReplyFooterParts,
  type ReplyFooterBotConfig,
} from './reply-footer.js'
import { normalizeTopicTitle, type TopicStatus } from './topic-title.js'

const MAX_LIST_CARD_ITEMS = 15

export interface TopicListCardCounts {
  readonly active: number
  readonly waiting: number
  readonly done: number
}

export interface TopicListCardItem {
  readonly title: string
  readonly status: TopicStatus
  readonly ownerName?: string
  readonly creatorName?: string
  readonly lastActorName?: string
  readonly updatedAtMs: number
  readonly turnCount?: number
  readonly threadUrl?: string
  readonly sessionUrl?: string
}

export interface TopicListCardOptions {
  readonly chatName?: string
  readonly filterLabel?: string
  readonly counts: TopicListCardCounts
  readonly items: readonly TopicListCardItem[]
  readonly nowMs?: number
  readonly totalMatched?: number
}

export interface TopicSummaryCardOptions {
  readonly topicTitle: string
  readonly status: TopicStatus
  readonly goal: string
  readonly progress: string
  readonly nextSteps: string
  readonly turnCount?: number
  readonly updatedAtMs?: number
  readonly fallbackMode?: boolean
  readonly bot: ReplyFooterBotConfig
  readonly sessionUrl?: string
  readonly threadUrl?: string
}

const STATUS_META: Readonly<
  Record<
    TopicStatus,
    {
      readonly icon: string
      readonly groupTitle: string
      readonly label: string
      readonly template: 'blue' | 'orange' | 'green'
    }
  >
> = {
  active: { icon: '🔵', groupTitle: '进行中', label: '进行中', template: 'blue' },
  waiting: { icon: '🟡', groupTitle: '待确认', label: '待确认', template: 'orange' },
  done: { icon: '✅', groupTitle: '近期完成', label: '已完成', template: 'green' },
}

function escapeCardMarkdownInline(raw: string): string {
  return raw
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
}

export function formatRelativeTopicTime(updatedAtMs: number, nowMs = Date.now()): string {
  const diffMs = Math.max(0, nowMs - updatedAtMs)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const d = new Date(updatedAtMs)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${m}-${day}`
}

function formatTopicListLine(item: TopicListCardItem, nowMs: number): string {
  const meta = STATUS_META[item.status]
  const safeTitle = escapeCardMarkdownInline(
    normalizeTopicTitle(item.title, 36) || '未命名话题',
  )
  const actor = escapeCardMarkdownInline(
    redactSecretsAndPii(item.lastActorName || item.ownerName || item.creatorName || ''),
  )
  const relTime = formatRelativeTopicTime(item.updatedAtMs, nowMs)
  const metaParts = [actor, relTime].filter(Boolean).join(' · ')
  const links: string[] = []
  if (item.threadUrl) links.push(`[进入话题](${item.threadUrl})`)
  if (item.sessionUrl) links.push(`[查看会话](${item.sessionUrl})`)
  const linkSuffix = links.length > 0 ? `  ${links.join(' · ')}` : ''
  return `${meta.icon} **${safeTitle}**${metaParts ? ` · ${metaParts}` : ''}${linkSuffix}`
}

/**
 * Builds a Schema 2.0 interactive card for `/tasks` (and alias `/topics`),
 * grouping items into 进行中 -> 待确认 -> 近期完成 and capping at 15 entries
 * so cards stay well within Feishu's 30KB payload limit.
 */
export function buildTopicListCard(options: TopicListCardOptions): Record<string, unknown> {
  const nowMs = options.nowMs ?? Date.now()
  const counts = options.counts
  const headerTitle = options.filterLabel
    ? `本群任务清单 · ${options.filterLabel}`
    : '本群任务清单'
  const statsLine = `<font color='grey'>进行中 ${counts.active} · 待确认 ${counts.waiting} · 已完成 ${counts.done}</font>`

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      text_size: 'notation',
      content: statsLine,
    },
  ]

  const capped = options.items.slice(0, MAX_LIST_CARD_ITEMS)
  if (capped.length === 0) {
    const emptyText = options.filterLabel
      ? `未找到匹配「${escapeCardMarkdownInline(options.filterLabel)}」的话题记录。`
      : '本群暂无话题任务记录。在群内发起话题讨论后会自动归档到此清单。'
    elements.push({
      tag: 'markdown',
      content: emptyText,
    })
  } else {
    const order: readonly TopicStatus[] = ['active', 'waiting', 'done']
    for (const status of order) {
      const groupItems = capped.filter((item) => item.status === status)
      if (groupItems.length === 0) continue
      const meta = STATUS_META[status]
      const lines = [
        `**${meta.groupTitle}** (${groupItems.length})`,
        ...groupItems.map((item) => formatTopicListLine(item, nowMs)),
      ]
      elements.push({ tag: 'hr' })
      elements.push({
        tag: 'markdown',
        content: lines.join('\n'),
      })
    }

    const totalMatched = options.totalMatched ?? options.items.length
    if (totalMatched > capped.length) {
      elements.push({
        tag: 'markdown',
        text_size: 'notation',
        content: `<font color='grey'>仅展示最近 ${capped.length} 条（共 ${totalMatched} 条匹配），可用 /tasks &lt;关键词&gt; 或 /tasks active|waiting|done 精确筛选</font>`,
      })
    }
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
    },
    header: {
      title: { tag: 'plain_text', content: headerTitle },
      template: 'blue',
    },
    body: { elements },
  }
}

function sanitizeSummarySection(raw: string, fallback: string, maxChars = 600): string {
  const clean = redactSecretsAndPii(raw).trim()
  if (!clean) return fallback
  const chars = [...clean]
  if (chars.length <= maxChars) return clean
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
}

/**
 * Builds a Schema 2.0 3-section recap card for `/summary`:
 * 原始目标 / 当前进展 / 待办与阻塞, sharing the standard reply footer.
 */
export function buildTopicSummaryCard(options: TopicSummaryCardOptions): Record<string, unknown> {
  const statusMeta = STATUS_META[options.status]
  const safeTitle = normalizeTopicTitle(options.topicTitle, 40) || '当前话题'
  const goal = sanitizeSummarySection(options.goal, '（未提取到明确初始目标）')
  const progress = sanitizeSummarySection(options.progress, '（暂无明确进展记录）')
  const nextSteps = sanitizeSummarySection(options.nextSteps, '暂无明确待办或阻塞项')

  const metaBits = [
    `${statusMeta.icon} ${statusMeta.label}`,
    ...(options.turnCount && options.turnCount > 0 ? [`共 ${options.turnCount} 轮对话`] : []),
    ...(options.fallbackMode ? ['快速抽取'] : []),
  ]
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      text_size: 'notation',
      content: `<font color='grey'>${escapeCardMarkdownInline(metaBits.join(' · '))}</font>`,
    },
    {
      tag: 'markdown',
      content: [
        `**原始目标**\n${goal}`,
        `**当前进展**\n${progress}`,
        `**待办与阻塞**\n${nextSteps}`,
      ].join('\n\n'),
    },
  ]

  const footerParts = resolveReplyFooterParts({
    bot: options.bot,
    topicTitle: safeTitle,
    ...(options.sessionUrl ? { sessionUrl: options.sessionUrl } : {}),
  })
  if (footerParts || options.threadUrl) {
    elements.push({ tag: 'hr' })
    const footerMd = footerParts ? formatCardReplyFooterMarkdown(footerParts) : ''
    const threadMd = options.threadUrl ? `[进入话题](${options.threadUrl})` : ''
    const combined =
      footerMd && threadMd ? `${footerMd}<font color='grey'> · </font>${threadMd}` : footerMd || threadMd
    elements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: combined,
    })
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
    },
    header: {
      title: { tag: 'plain_text', content: `话题回顾 · ${safeTitle}` },
      template: statusMeta.template,
    },
    body: { elements },
  }
}
