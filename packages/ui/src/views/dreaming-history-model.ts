import type {
  BotRecord,
  DreamSession,
  DreamSkippedStage,
  DreamStageSession,
  SessionPreviewItem,
  SessionPreviewToolCall,
} from '../types.js'

export interface DreamStageEntry {
  readonly stage: DreamStageSession['stage']
  readonly label: string
  readonly shortLabel: string
  readonly sessionId: string
  readonly durationMs: number
  readonly isPrimary: boolean
}

export interface DreamBotDateCluster {
  readonly botId: string
  readonly botName: string
  readonly runs: readonly DreamSession[]
  readonly stageCount: number
  readonly latestActivityMs: number
}

export interface DreamDateGroup {
  readonly dateKey: string
  readonly botClusters: readonly DreamBotDateCluster[]
  readonly runCount: number
  readonly botCount: number
  readonly stageCount: number
}

export interface DreamBotFacet {
  readonly botId: string
  readonly name: string
  readonly avatarUrl?: string
  readonly runCount: number
  readonly latestActivityMs: number
}

export interface DreamDateFacet {
  readonly dateKey: string
  readonly runCount: number
  readonly stageCount: number
}

export interface DreamOutputBadge {
  readonly tone: 'success' | 'info' | 'warning' | 'neutral' | 'danger'
  readonly text: string
}

export type PreviewTimelineBlock =
  | { readonly kind: 'user'; readonly item: SessionPreviewItem }
  | { readonly kind: 'assistant'; readonly item: SessionPreviewItem }
  | { readonly kind: 'status'; readonly item: SessionPreviewItem }
  | {
      readonly kind: 'trajectory'
      readonly id: string
      readonly items: readonly SessionPreviewItem[]
      readonly toolCount: number
      readonly errorCount: number
      readonly reasoningCount: number
    }

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatLocalDateKey(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return '未知日期'
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function formatLocalClockTime(ms?: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ''
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function resolveDreamDateKey(run: Pick<DreamSession, 'dateKey' | 'createdAtMs' | 'lastActivityMs'>): string {
  const raw = run.dateKey?.trim()
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  return formatLocalDateKey(run.createdAtMs || run.lastActivityMs)
}

export function formatDreamDateHeading(
  dateKey: string,
  now = new Date(),
): { readonly primary: string; readonly relative?: string } {
  const todayKey = formatLocalDateKey(now.getTime())
  if (dateKey === todayKey) return { primary: dateKey, relative: '今天' }
  const yesterday = new Date(now.getTime())
  yesterday.setDate(yesterday.getDate() - 1)
  if (dateKey === formatLocalDateKey(yesterday.getTime())) {
    return { primary: dateKey, relative: '昨天' }
  }
  return { primary: dateKey }
}

export function formatCompactStageLabel(label: string, stage: DreamStageSession['stage']): string {
  const trimmed = label.trim()
  const batchMatch = /阶段一\s*[·・]\s*增量提炼\s*(\d+\/\d+)/.exec(trimmed)
  if (batchMatch) return `阶段一 ${batchMatch[1]}`
  if (trimmed.includes('阶段一')) return '阶段一 · 提炼'
  if (trimmed.includes('阶段二')) return '阶段二 · 验真'
  if (trimmed.includes('阶段三')) return '阶段三 · 盘点'
  if (stage === 'ingest') return '阶段一'
  if (stage === 'deep_consolidate') return '阶段二'
  if (stage === 'proactive_audit') return '阶段三'
  return trimmed || '整理会话'
}

export const DREAM_NO_SESSION_PREFIX = 'dream-nosession-'

export function isSyntheticDreamRecordId(id?: string): boolean {
  return Boolean(id && id.startsWith(DREAM_NO_SESSION_PREFIX))
}

export function isCancelledDreamSession(
  run: Pick<DreamSession, 'status' | 'summary'>,
): boolean {
  if (run.status !== 'failed') return false
  const summary = run.summary?.trim() ?? ''
  return summary === '已手动取消' || summary === '整理已取消'
}

export function resolveDreamStages(run: DreamSession): DreamStageEntry[] {
  const rawStages = run.proactiveStats?.stageSessions
  if (Array.isArray(rawStages) && rawStages.length > 0) {
    return rawStages.map((st) => ({
      stage: st.stage,
      label: st.label,
      shortLabel: formatCompactStageLabel(st.label, st.stage),
      sessionId: st.sessionId,
      durationMs: st.durationMs,
      isPrimary: st.sessionId === run.sessionId,
    }))
  }
  if (isSyntheticDreamRecordId(run.sessionId)) {
    return []
  }
  const fallbackLabel = run.status === 'running' ? '正在执行记忆整理…' : '记忆整理会话'
  return [
    {
      stage: 'deep_consolidate',
      label: fallbackLabel,
      shortLabel: '记忆整理',
      sessionId: run.sessionId,
      durationMs: run.durationMs ?? 0,
      isPrimary: true,
    },
  ]
}

export type DreamTimelineRow =
  | { readonly kind: 'executed'; readonly stage: DreamStageEntry }
  | { readonly kind: 'skipped'; readonly skipped: DreamSkippedStage }

const STAGE_ORDER: Record<DreamStageSession['stage'], number> = {
  ingest: 0,
  deep_consolidate: 1,
  proactive_audit: 2,
}

/**
 * Interleaves executed and skipped stages in chronological stage order
 * (`ingest -> deep_consolidate -> proactive_audit`), placing executed entries before skipped ones within the same stage.
 */
export function buildDreamTimelineRows(
  stages: readonly DreamStageEntry[],
  skippedStages: readonly DreamSkippedStage[],
): DreamTimelineRow[] {
  if (skippedStages.length === 0) {
    return stages.map((stage) => ({ kind: 'executed', stage }))
  }
  const tagged: Array<{ row: DreamTimelineRow; stageRank: number; kindRank: number; index: number }> = [
    ...stages.map((stage, index) => ({
      row: { kind: 'executed', stage } as const,
      stageRank: STAGE_ORDER[stage.stage] ?? 9,
      kindRank: 0,
      index,
    })),
    ...skippedStages.map((skipped, index) => ({
      row: { kind: 'skipped', skipped } as const,
      stageRank: STAGE_ORDER[skipped.stage] ?? 9,
      kindRank: 1,
      index,
    })),
  ]
  tagged.sort((a, b) => a.stageRank - b.stageRank || a.kindRank - b.kindRank || a.index - b.index)
  return tagged.map((t) => t.row)
}

export function resolveDreamSkippedStages(
  run: Pick<DreamSession, 'proactiveStats'>,
): readonly DreamSkippedStage[] {
  const skipped = run.proactiveStats?.skippedStages
  return Array.isArray(skipped) && skipped.length > 0 ? skipped : []
}

export function formatDreamSkippedBadgeText(
  skippedStages?: readonly Pick<DreamSkippedStage, 'stage'>[],
): string {
  if (!skippedStages || skippedStages.length === 0) return ''
  if (skippedStages.length === 1) {
    const only = skippedStages[0]!.stage
    if (only === 'proactive_audit') return '跳过阶段三'
    if (only === 'deep_consolidate') return '跳过阶段二'
    return '阶段一未排空'
  }
  return `跳过 ${skippedStages.length} 个阶段`
}

export function buildDreamOutputBadges(run: DreamSession): DreamOutputBadge[] {
  if (run.status === 'running') {
    return [{ tone: 'info', text: '整理中' }]
  }
  if (isCancelledDreamSession(run)) {
    return [{ tone: 'neutral', text: '已取消' }]
  }
  if (run.status === 'failed') {
    return [{ tone: 'danger', text: '失败' }]
  }
  const badges: DreamOutputBadge[] = []
  const ms = run.memoryStats
  if (ms) {
    const memParts = [
      ms.created > 0 ? `新增 ${ms.created}` : null,
      ms.updated > 0 ? `更新 ${ms.updated}` : null,
      ms.superseded > 0 ? `纠偏 ${ms.superseded}` : null,
      ms.archived > 0 ? `归档 ${ms.archived}` : null,
      ms.verified && ms.verified > 0 ? `核验 ${ms.verified}` : null,
    ].filter(Boolean)
    if (memParts.length > 0) {
      badges.push({ tone: 'success', text: memParts.join(' · ') })
    }
  }
  const ps = run.proactiveStats
  if (ps) {
    const proactiveParts = [
      ps.remindersCreated > 0 ? `提醒 +${ps.remindersCreated}` : null,
      ps.remindersUpdated && ps.remindersUpdated > 0 ? `更新提醒 ${ps.remindersUpdated}` : null,
      ps.worktreesCreated > 0 ? `分支 +${ps.worktreesCreated}` : null,
      ps.ruleReflectionRan
        ? ps.ruleSuggestionsCount && ps.ruleSuggestionsCount > 0
          ? `规则反思 ${ps.ruleSuggestionsCount} 项建议`
          : '规则反思'
        : null,
    ].filter(Boolean)
    if (proactiveParts.length > 0) {
      badges.push({ tone: 'info', text: proactiveParts.join(' · ') })
    }
    const skippedBadge = formatDreamSkippedBadgeText(ps.skippedStages)
    if (skippedBadge) {
      badges.push({ tone: 'warning', text: skippedBadge })
    }
  }
  if (badges.length === 0 && run.outcome === 'no_change') {
    badges.push({ tone: 'neutral', text: '无新增变更' })
  }
  return badges
}

export function filterDreamSessions(
  sessions: readonly DreamSession[],
  input: {
    readonly botId: string
    readonly dateKey?: string
    readonly query?: string
    readonly botsById?: ReadonlyMap<string, Pick<BotRecord, 'id' | 'name'>>
  },
): DreamSession[] {
  const { botId, dateKey = '', query = '', botsById } = input
  const q = query.trim().toLowerCase()
  return sessions.filter((run) => {
    if (botId && run.botId !== botId) return false
    if (dateKey && resolveDreamDateKey(run) !== dateKey) return false
    if (!q) return true
    const botName = (botsById?.get(run.botId)?.name ?? run.botName ?? '').toLowerCase()
    const stages = resolveDreamStages(run)
    const skippedStages = resolveDreamSkippedStages(run)
    return (
      botName.includes(q) ||
      run.botId.toLowerCase().includes(q) ||
      run.workspaceName.toLowerCase().includes(q) ||
      (run.model ?? '').toLowerCase().includes(q) ||
      resolveDreamDateKey(run).includes(q) ||
      (run.summary ?? '').toLowerCase().includes(q) ||
      stages.some((st) => st.label.toLowerCase().includes(q) || st.sessionId.toLowerCase().includes(q)) ||
      skippedStages.some(
        (sk) => sk.label.toLowerCase().includes(q) || sk.detail.toLowerCase().includes(q),
      )
    )
  })
}

export function collectDreamingBotFacets(
  sessions: readonly DreamSession[],
  bots: readonly BotRecord[],
): DreamBotFacet[] {
  const stats = new Map<string, { count: number; latest: number; fallbackName: string }>()
  for (const run of sessions) {
    const prev = stats.get(run.botId)
    if (prev) {
      prev.count += 1
      if (run.lastActivityMs > prev.latest) prev.latest = run.lastActivityMs
    } else {
      stats.set(run.botId, {
        count: 1,
        latest: run.lastActivityMs,
        fallbackName: run.botName || run.botId,
      })
    }
  }

  const out: DreamBotFacet[] = bots.map((b) => {
    const hit = stats.get(b.id)
    return {
      botId: b.id,
      name: b.name,
      ...(b.avatarUrl ? { avatarUrl: b.avatarUrl } : {}),
      runCount: hit?.count ?? 0,
      latestActivityMs: hit?.latest ?? 0,
    }
  })

  // Preserve historical runs from bots that were later removed.
  const knownBotIds = new Set(bots.map((b) => b.id))
  for (const [botId, hit] of stats.entries()) {
    if (knownBotIds.has(botId)) continue
    out.push({
      botId,
      name: hit.fallbackName,
      runCount: hit.count,
      latestActivityMs: hit.latest,
    })
  }

  return out.sort(
    (a, b) =>
      (b.runCount > 0 ? 1 : 0) - (a.runCount > 0 ? 1 : 0) ||
      b.latestActivityMs - a.latestActivityMs ||
      a.name.localeCompare(b.name, 'zh-CN'),
  )
}

export function collectDreamingDateFacets(sessions: readonly DreamSession[]): DreamDateFacet[] {
  const byDate = new Map<string, { runCount: number; stageCount: number }>()
  for (const run of sessions) {
    const dk = resolveDreamDateKey(run)
    const stages = resolveDreamStages(run).length
    const prev = byDate.get(dk)
    if (prev) {
      prev.runCount += 1
      prev.stageCount += stages
    } else {
      byDate.set(dk, { runCount: 1, stageCount: stages })
    }
  }
  return Array.from(byDate.entries())
    .map(([dateKey, counts]) => ({ dateKey, ...counts }))
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey))
}

/**
 * Groups Dreaming runs by date descending, and within each date clusters each agent's
 * runs together so multi-stage sessions stay cleanly organized per agent per day.
 */
export function buildDreamingDateGroups(
  sessions: readonly DreamSession[],
  botsById?: ReadonlyMap<string, Pick<BotRecord, 'id' | 'name'>>,
): DreamDateGroup[] {
  const byDate = new Map<string, DreamSession[]>()
  for (const run of sessions) {
    const dk = resolveDreamDateKey(run)
    const list = byDate.get(dk)
    if (list) list.push(run)
    else byDate.set(dk, [run])
  }

  const dateKeys = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a))
  return dateKeys.map((dateKey) => {
    const dateRuns = byDate.get(dateKey) ?? []
    const byBot = new Map<string, DreamSession[]>()
    for (const run of dateRuns) {
      const list = byBot.get(run.botId)
      if (list) list.push(run)
      else byBot.set(run.botId, [run])
    }

    const botClusters: DreamBotDateCluster[] = Array.from(byBot.entries())
      .map(([botId, runs]) => {
        const sortedRuns = [...runs].sort((a, b) => b.lastActivityMs - a.lastActivityMs)
        const botName = botsById?.get(botId)?.name || sortedRuns[0]?.botName || botId
        const stageCount = sortedRuns.reduce((acc, r) => acc + resolveDreamStages(r).length, 0)
        return {
          botId,
          botName,
          runs: sortedRuns,
          stageCount,
          latestActivityMs: sortedRuns[0]?.lastActivityMs ?? 0,
        }
      })
      .sort((a, b) => b.latestActivityMs - a.latestActivityMs || a.botName.localeCompare(b.botName, 'zh-CN'))

    const stageCount = botClusters.reduce((acc, c) => acc + c.stageCount, 0)
    return {
      dateKey,
      botClusters,
      runCount: dateRuns.length,
      botCount: botClusters.length,
      stageCount,
    }
  })
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

const TOOL_SUMMARY_KEYS = [
  'CommandLine',
  'command',
  'cmd',
  'Path',
  'path',
  'file_path',
  'filePath',
  'target',
  'query',
  'pattern',
  'title',
  'url',
  'toolSummary',
]

export function summarizeToolCallPreview(tool: SessionPreviewToolCall): string {
  const raw = tool.arguments.trim()
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      for (const key of TOOL_SUMMARY_KEYS) {
        const val = rec[key]
        if (typeof val === 'string' && val.trim()) {
          return val.replace(/\s+/g, ' ').trim().slice(0, 120)
        }
      }
      for (const val of Object.values(rec)) {
        if (typeof val === 'string' && val.trim()) {
          return val.replace(/\s+/g, ' ').trim().slice(0, 120)
        }
      }
    }
  } catch {
    // Raw arguments may be non-JSON or truncated JSON; fall back to compact single-line preview.
  }
  return raw.replace(/\s+/g, ' ').slice(0, 120)
}

function isTrajectoryItem(item: SessionPreviewItem): boolean {
  if (item.kind === 'tool') return true
  if (item.kind === 'assistant' && !item.text && Boolean(item.reasoning)) return true
  return false
}

/**
 * Collapses consecutive reasoning-only & tool-call steps into grouped trajectory blocks
 * so the preview drawer surfaces final assistant replies cleanly while keeping every step inspectable.
 */
export function groupPreviewTimeline(items: readonly SessionPreviewItem[]): PreviewTimelineBlock[] {
  const blocks: PreviewTimelineBlock[] = []
  let buffer: SessionPreviewItem[] = []

  const flushTrajectory = () => {
    if (buffer.length === 0) return
    let toolCount = 0
    let errorCount = 0
    let reasoningCount = 0
    for (const it of buffer) {
      if (it.kind === 'tool') {
        toolCount += 1
        if (it.tool?.isError) errorCount += 1
      } else if (it.reasoning) {
        reasoningCount += 1
      }
    }
    blocks.push({
      kind: 'trajectory',
      id: `traj-${buffer[0]!.id}`,
      items: buffer,
      toolCount,
      errorCount,
      reasoningCount,
    })
    buffer = []
  }

  for (const item of items) {
    if (isTrajectoryItem(item)) {
      buffer.push(item)
      continue
    }
    flushTrajectory()
    if (item.kind === 'user') blocks.push({ kind: 'user', item })
    else if (item.kind === 'assistant') blocks.push({ kind: 'assistant', item })
    else if (item.kind === 'status') blocks.push({ kind: 'status', item })
  }
  flushTrajectory()
  return blocks
}
