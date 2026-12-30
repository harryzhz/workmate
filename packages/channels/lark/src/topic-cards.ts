import { redactSecretsAndPii } from './cards.js'
import {
  formatCardReplyFooterMarkdown,
  resolveReplyFooterParts,
  type ReplyFooterBotConfig,
} from './reply-footer.js'
import {
  TOPIC_STATUSES,
  TOPIC_TITLE_MANUAL_MAX_CHARS,
  normalizeTopicTitle,
  sanitizeTopicTitle,
  truncateTopicTextByChars,
  type TopicStatus,
} from './topic-title.js'

const MAX_LIST_CARD_ITEMS = 15
export const LIVE_TOPIC_BOARD_CARD_MAX_BYTES = 20_000
const MAX_BOARD_OPEN_ITEMS = 10
const MAX_BOARD_DONE_ITEMS = 5

export interface TopicListCardCounts {
  readonly active: number
  readonly waiting: number
  readonly done: number
  readonly failed?: number
  readonly unverified?: number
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

export interface LiveTopicBoardCardItem extends TopicListCardItem {
  readonly topicAnchor: string
}

export interface LiveTopicBoardCardOptions {
  readonly chatId: string
  readonly chatName?: string
  readonly counts: TopicListCardCounts
  readonly openItems: readonly LiveTopicBoardCardItem[]
  readonly doneItems: readonly LiveTopicBoardCardItem[]
  readonly boardUrl?: string
  readonly nowMs?: number
  readonly maxBytes?: number
}

const STATUS_META: Readonly<
  Record<
    TopicStatus,
    {
      readonly icon: string
      readonly label: string
      readonly template: 'blue' | 'orange' | 'green'
    }
  >
> = {
  active: { icon: '🔵', label: '进行中', template: 'blue' },
  waiting: { icon: '🟡', label: '待确认', template: 'orange' },
  done: { icon: '✅', label: '已完成', template: 'green' },
  failed: { icon: '⚠️', label: '异常', template: 'orange' },
  unverified: { icon: '⚪', label: '待核实', template: 'blue' },
}

export function topicStatusLabel(status: TopicStatus): string {
  return STATUS_META[status].label
}

function statusHeading(status: TopicStatus, size: number): string {
  const title = status === 'done' ? '近期完成' : topicStatusLabel(status)
  return `**${title}** (${size})`
}

export function formatTopicCounts(counts: TopicListCardCounts): string {
  return TOPIC_STATUSES
    .filter(status => (status !== 'failed' && status !== 'unverified') || counts[status])
    .map(status => `${topicStatusLabel(status)} ${counts[status]}`)
    .join(' · ')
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
  const safeTitle = escapeCardMarkdownInline(normalizeTopicTitle(item.title) || '未命名话题')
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
 * grouping items by status and capping at 15 entries
 * so cards stay well within Feishu's 30KB payload limit.
 */
export function buildTopicListCard(options: TopicListCardOptions): Record<string, unknown> {
  const nowMs = options.nowMs ?? Date.now()
  const counts = options.counts
  const headerTitle = options.filterLabel
    ? `本群任务清单 · ${options.filterLabel}`
    : '本群任务清单'
  const statsLine = `<font color='grey'>${formatTopicCounts(counts)}</font>`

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
    for (const status of TOPIC_STATUSES) {
      const groupItems = capped.filter((item) => item.status === status)
      if (groupItems.length === 0) continue
      const lines = [
        statusHeading(status, groupItems.length),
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
        content: `<font color='grey'>仅展示最近 ${capped.length} 条（共 ${totalMatched} 条匹配），可用 /tasks &lt;关键词&gt; 或 /tasks ${TOPIC_STATUSES.join('|')} 精确筛选</font>`,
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
  return truncateTopicTextByChars(clean, maxChars)
}

/**
 * Builds a Schema 2.0 3-section recap card for `/summary`:
 * 原始目标 / 当前进展 / 待办与阻塞, sharing the standard reply footer.
 */
export function buildTopicSummaryCard(options: TopicSummaryCardOptions): Record<string, unknown> {
  const statusMeta = STATUS_META[options.status]
  const safeTitle = sanitizeTopicTitle(options.topicTitle) || '当前话题'
  const headerTitle = truncateTopicTextByChars(safeTitle, TOPIC_TITLE_MANUAL_MAX_CHARS)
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
      title: { tag: 'plain_text', content: `话题回顾 · ${headerTitle}` },
      template: statusMeta.template,
    },
    body: { elements },
  }
}

function formatBoardClockTime(timestampMs: number): string {
  const d = new Date(timestampMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function buildLiveBoardRowElement(
  chatId: string,
  item: LiveTopicBoardCardItem,
  nowMs: number,
  maxTitleChars: number,
): Record<string, unknown> {
  const meta = STATUS_META[item.status]
  const safeTitle = escapeCardMarkdownInline(
    normalizeTopicTitle(item.title, maxTitleChars) || '未命名话题',
  )
  const actor = escapeCardMarkdownInline(
    redactSecretsAndPii(item.lastActorName || item.ownerName || item.creatorName || ''),
  )
  const relTime = formatRelativeTopicTime(item.updatedAtMs, nowMs)
  const metaParts = [actor, relTime].filter(Boolean).join(' · ')
  const links: string[] = []
  if (item.threadUrl) links.push(`[进入话题](${item.threadUrl})`)
  if (item.sessionUrl) links.push(`[查看](${item.sessionUrl})`)
  const secondLine = [metaParts, links.join(' · ')].filter(Boolean).join('  ')
  const content = secondLine
    ? `${meta.icon} **${safeTitle}**\n<font color='grey'>${secondLine}</font>`
    : `${meta.icon} **${safeTitle}**`

  const isDone = item.status === 'done'
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 5,
        vertical_align: 'center',
        elements: [
          {
            tag: 'markdown',
            text_size: 'notation',
            content,
          },
        ],
      },
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: isDone ? '重开' : '结单' },
            type: 'default',
            size: 'tiny',
            value: {
              kind: 'topic_board',
              op: isDone ? 'reopen' : 'mark_done',
              chatId,
              topicAnchor: item.topicAnchor,
            },
          },
        ],
      },
    ],
  }
}

function assembleLiveBoardCard(
  options: LiveTopicBoardCardOptions,
  openSlice: readonly LiveTopicBoardCardItem[],
  doneSlice: readonly LiveTopicBoardCardItem[],
  maxTitleChars: number,
): Record<string, unknown> {
  const nowMs = options.nowMs ?? Date.now()
  const { counts, chatId } = options
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      text_size: 'notation',
      content: `<font color='grey'>${formatTopicCounts(counts)} · 更新于 ${formatBoardClockTime(nowMs)}</font>`,
    },
  ]

  if (openSlice.length === 0 && doneSlice.length === 0) {
    elements.push({
      tag: 'markdown',
      content: '本群暂无话题任务记录。在群内发起话题讨论后会自动同步至此看板。',
    })
  } else {
    for (const status of TOPIC_STATUSES) {
      const items = status === 'done' ? doneSlice : openSlice.filter(item => item.status === status)
      if (items.length === 0) continue
      elements.push({ tag: 'hr' })
      elements.push({
        tag: 'markdown',
        text_size: 'notation',
        content: statusHeading(status, items.length),
      })
      for (const item of items) {
        elements.push(buildLiveBoardRowElement(chatId, item, nowMs, maxTitleChars))
      }
    }
  }

  const footerColumns: Record<string, unknown>[] = [
    {
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '刷新看板' },
          type: 'default',
          size: 'small',
          value: {
            kind: 'topic_board',
            op: 'refresh',
            chatId,
          },
        },
      ],
    },
  ]
  if (options.boardUrl) {
    footerColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '打开完整看板' },
          type: 'primary_text',
          size: 'small',
          behaviors: [
            {
              type: 'open_url',
              default_url: options.boardUrl,
              pc_url: options.boardUrl,
              ios_url: options.boardUrl,
              android_url: options.boardUrl,
            },
          ],
        },
      ],
    })
  }
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: footerColumns,
  })

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
    },
    header: {
      title: { tag: 'plain_text', content: '本群任务看板' },
      template: 'blue',
    },
    body: { elements },
  }
}

/**
 * Builds the single living group task board card (Schema 2.0) with strict byte-size
 * guardrails (`<= 20KB`), compact status groups (up to 10 open and 5 completed items),
 * per-row quick actions (`结单`/`重开`), and a footer refresh + optional read-only web link.
 */
export function buildLiveTopicBoardCard(
  options: LiveTopicBoardCardOptions,
): Record<string, unknown> {
  const maxBytes = Math.max(4_096, options.maxBytes ?? LIVE_TOPIC_BOARD_CARD_MAX_BYTES)
  let openSlice = options.openItems.slice(0, MAX_BOARD_OPEN_ITEMS)
  let doneSlice = options.doneItems.slice(0, MAX_BOARD_DONE_ITEMS)
  let maxTitleChars = TOPIC_TITLE_MANUAL_MAX_CHARS

  let card = assembleLiveBoardCard(options, openSlice, doneSlice, maxTitleChars)
  while (Buffer.byteLength(JSON.stringify(card), 'utf8') > maxBytes) {
    if (doneSlice.length > 0) {
      doneSlice = doneSlice.slice(0, doneSlice.length - 1)
    } else if (openSlice.length > 1) {
      openSlice = openSlice.slice(0, openSlice.length - 1)
    } else if (maxTitleChars > 14) {
      maxTitleChars = Math.max(14, maxTitleChars - 6)
    } else if (openSlice.length > 0) {
      openSlice = []
    } else {
      break
    }
    card = assembleLiveBoardCard(options, openSlice, doneSlice, maxTitleChars)
  }
  return card
}
