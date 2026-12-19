import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWritePrivateFile } from '../atomic-fs.js'
import {
  findNextWorkday,
  formatDreamSkippedBadge,
  isNonWorkday,
  renderListenerRuleWeeklyReport,
  renderMemoryAuditReport,
  resolveEffectiveRouterConfig,
  type LarkBotConfig,
  type LarkDreamProactiveStats,
  type LarkDreamSkippedStage,
  type LarkMemoryMutationStats,
  type ListenerRuleWeeklyDiagnosis,
  type ListenerRuleWeeklyMetric,
  type RepoRemoteDiffSnapshot,
} from '@workmate/channel-lark'
import type { MemoryService } from '../memory-service.js'
import type { LarkBridgeStore } from '../store.js'
import { inspectAllActiveWorktrees } from './repo-inspector.js'
import type { PreparedDigestItem } from './transcript-collector.js'

export const MAX_DREAM_JOURNAL_ENTRIES = 30
const MAX_JOURNAL_ENTRIES = MAX_DREAM_JOURNAL_ENTRIES
export const STANDARD_DREAMING_ARTIFACT_FILES: ReadonlySet<string> = new Set([
  'DREAMS.md',
  'state.json',
  'listener-rules-weekly.md',
  'recent-transcripts.md',
  'stage1-notes.md',
  'memory-audit.md',
  'open-loops-snapshot.md',
])
const RECENT_LOOP_WINDOW_MS = 48 * 60 * 60_000
const MAX_RULE_REFLECTION_SUMMARY_CHARS = 280

function atomicWritePrivate(filePath: string, content: string): void {
  atomicWritePrivateFile(filePath, content)
}

export function stripMarkdownForSummary(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(?:^|\s)-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function formatMemoryStatsBadge(stats?: LarkMemoryMutationStats): string {
  if (!stats) return ''
  const parts: string[] = []
  if (stats.created > 0) parts.push(`新增 ${stats.created}`)
  if (stats.updated > 0) parts.push(`更新 ${stats.updated}`)
  if (stats.superseded > 0) parts.push(`纠偏 ${stats.superseded}`)
  if (stats.archived > 0) parts.push(`归档 ${stats.archived}`)
  if (stats.verified && stats.verified > 0) parts.push(`核验 ${stats.verified}`)
  return parts.join(' · ')
}

export function formatProactiveStatsBadge(stats?: LarkDreamProactiveStats): string {
  if (!stats) return ''
  const parts: string[] = []
  if (stats.remindersCreated > 0) parts.push(`提醒 +${stats.remindersCreated}`)
  if (stats.remindersUpdated && stats.remindersUpdated > 0) {
    parts.push(`更新提醒 ${stats.remindersUpdated}`)
  }
  if (stats.worktreesCreated > 0) parts.push(`分支 +${stats.worktreesCreated}`)
  if (stats.ruleReflectionRan) {
    const sug = stats.ruleSuggestionsCount ?? 0
    parts.push(sug > 0 ? `规则反思 ${sug} 项建议` : '规则反思健康')
  }
  if (stats.backlogRemaining > 0) parts.push(`剩余积压 ${stats.backlogRemaining}`)
  const skippedBadge = formatDreamSkippedBadge(stats.skippedStages)
  if (skippedBadge) parts.push(skippedBadge)
  return parts.join(' · ')
}

export function formatStageDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1s'
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`
  const mins = Math.floor(ms / 60_000)
  const remSec = Math.round((ms % 60_000) / 1000)
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
}

export function buildIngestCutoffSkip(input: {
  readonly remainingBatches: number
  readonly remainingSessions: number
  readonly elapsedMs: number
  readonly maxDurationMinutes: number
  readonly hitTotalDeadline: boolean
}): LarkDreamSkippedStage {
  const { remainingBatches, remainingSessions, elapsedMs, maxDurationMinutes, hitTotalDeadline } =
    input
  const elapsed = formatStageDurationCompact(elapsedMs)
  return {
    stage: 'ingest',
    label: `阶段一 · 增量提炼（剩余 ${remainingBatches} 批）`,
    reason: hitTotalDeadline ? 'duration_budget' : 'reserved_for_next_stage',
    detail: hitTotalDeadline
      ? `已达总时长上限 ${maxDurationMinutes}m（已用 ${elapsed}），剩余 ${remainingBatches} 批（${remainingSessions} 个会话）延后至下次整理`
      : `已用 ${elapsed} / ${maxDurationMinutes}m，为后续阶段预留窗口，剩余 ${remainingBatches} 批（${remainingSessions} 个会话）延后至下次整理`,
  }
}

export function buildStageCutoffSkip(input: {
  readonly stage: 'deep_consolidate' | 'proactive_audit'
  readonly elapsedMs: number
  readonly maxDurationMinutes: number
  readonly hitTotalDeadline: boolean
  readonly proactiveReserveMinutes: number
}): LarkDreamSkippedStage {
  const { stage, elapsedMs, maxDurationMinutes, hitTotalDeadline, proactiveReserveMinutes } = input
  const elapsed = formatStageDurationCompact(elapsedMs)
  if (stage === 'deep_consolidate') {
    return {
      stage,
      label: '阶段二 · 深度睡眠',
      reason: hitTotalDeadline ? 'duration_budget' : 'reserved_for_next_stage',
      detail: hitTotalDeadline
        ? `已达总时长上限 ${maxDurationMinutes}m（已用 ${elapsed}），跳过深度睡眠`
        : `剩余不足 ${proactiveReserveMinutes}m（已用 ${elapsed} / ${maxDurationMinutes}m），为阶段三预留窗口`,
    }
  }
  return {
    stage,
    label: '阶段三 · 前瞻盘点',
    reason: 'duration_budget',
    detail: `已达总时长上限 ${maxDurationMinutes}m（已用 ${elapsed}），跳过前瞻盘点`,
  }
}

export function extractRuleReflectionSummary(
  replyText: string,
  diagnoses: readonly ListenerRuleWeeklyDiagnosis[],
): string {
  const lines = replyText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const matched: string[] = []
  let capturing = false
  for (const line of lines) {
    const prefixMatch = /^(?:[-*•]\s*)?(?:\*\*)?规则反思[：:](?:\*\*)?\s*(.*)$/.exec(line)
    if (prefixMatch) {
      capturing = true
      const rest = prefixMatch[1]?.trim()
      if (rest) matched.push(rest)
      continue
    }
    if (capturing) {
      if (/^#{1,4}\s/.test(line)) break
      if (/^(?:[-*•]|\d+[.)])\s+/.test(line)) {
        matched.push(line.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
        if (matched.length >= 3) break
      } else {
        break
      }
    }
  }
  const raw =
    matched.length > 0
      ? stripMarkdownForSummary(matched.join('；'))
      : diagnoses.length > 0
        ? diagnoses
            .slice(0, 2)
            .map((d) => `${d.ruleName}（${d.chatName}）：${d.headline}`)
            .join('；')
        : '本周监听规则整体健康，暂无需调整。'
  return raw.length > MAX_RULE_REFLECTION_SUMMARY_CHARS
    ? `${raw.slice(0, MAX_RULE_REFLECTION_SUMMARY_CHARS).trimEnd()}…`
    : raw
}

export function formatDateKey(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function formatLocalDateTime(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}`
}

export function parseMinutesOfDay(hhmm: string): number | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim())
  if (!match) return undefined
  return Number(match[1]) * 60 + Number(match[2])
}

/**
 * Computes a sensible daytime local timestamp (`YYYY-MM-DD HH:mm`) for Dreaming-created
 * follow-up reminders so overnight runs naturally schedule for the coming morning
 * and daytime manual runs schedule 2 hours ahead (or next morning if entering quiet hours).
 */
export function computeNextWorkdayMorning(
  now: Date,
  quietHoursEnd = '08:00',
  skipNonWorkdays = false,
): string {
  const endMins = parseMinutesOfDay(quietHoursEnd) ?? 8 * 60
  const preferredMorningMins = Math.max(9 * 60 + 30, Math.min(11 * 60, endMins + 30))
  const curMins = now.getHours() * 60 + now.getMinutes()

  const applyNonWorkdaySkip = (d: Date): Date => {
    if (!skipNonWorkdays || !isNonWorkday(d)) return d
    const next = findNextWorkday(d)
    next.setHours(Math.floor(preferredMorningMins / 60), preferredMorningMins % 60, 0, 0)
    return next
  }

  const target = new Date(now.getTime())
  if (curMins < preferredMorningMins - 15) {
    target.setHours(Math.floor(preferredMorningMins / 60), preferredMorningMins % 60, 0, 0)
    return formatLocalDateTime(applyNonWorkdaySkip(target))
  }

  const twoHoursLater = new Date(now.getTime() + 2 * 60 * 60_000)
  const laterMins = twoHoursLater.getHours() * 60 + twoHoursLater.getMinutes()
  if (twoHoursLater.getDate() === now.getDate() && laterMins < 20 * 60) {
    twoHoursLater.setSeconds(0, 0)
    return formatLocalDateTime(applyNonWorkdaySkip(twoHoursLater))
  }

  target.setDate(target.getDate() + 1)
  target.setHours(Math.floor(preferredMorningMins / 60), preferredMorningMins % 60, 0, 0)
  return formatLocalDateTime(applyNonWorkdaySkip(target))
}

export interface DreamArtifactWriterHost {
  readonly dataDir: string
  readonly store: LarkBridgeStore
}

export function writeDreamTranscriptDigest(
  host: DreamArtifactWriterHost,
  botId: string,
  dateKey: string,
  items: readonly PreparedDigestItem[],
): string {
  const dreamDir = join(host.dataDir, 'dreaming', botId)
  mkdirSync(dreamDir, { recursive: true, mode: 0o700 })
  const digestPath = join(dreamDir, 'recent-transcripts.md')

  if (items.length === 0) {
    atomicWritePrivate(
      digestPath,
      `# Dreaming Transcript Digest (${dateKey})\n\n（本次为手动触发，暂无未处理的新增会话记录；请结合当前代码库核查并清理长期记忆中的过期内容。）\n`,
    )
    return digestPath
  }

  const sections: string[] = [`# Dreaming Transcript Digest (${dateKey})\n`]
  for (const item of items) {
    const ms = item.session
    const chatLabel = host.store.resolveChatName(ms.botId, ms.chatId) || ms.chatId
    const dateStr = formatLocalDateTime(new Date(ms.lastActivityMs))
    const dupSuffix =
      item.duplicateCount > 1 ? ` · 同主题重复 ${item.duplicateCount} 次已折叠` : ''
    const threadSuffix = item.digest.rootMessageId
      ? ` · thread_reply_to=${item.digest.rootMessageId}`
      : ''
    const stateSuffix = item.digest.wasInterrupted ? ' · 状态:曾中断' : ''
    const participantsLine =
      item.digest.participants.length > 0
        ? `参与成员：${item.digest.participants.map((p) => `${p.name}(open_id="${p.openId}")`).join('、')}\n\n`
        : ''
    sections.push(
      `## Session ${ms.sessionId} · chat_id=${ms.chatId} (${chatLabel})${threadSuffix} · ${dateStr}${stateSuffix}${dupSuffix}\n\n${participantsLine}${item.digest.markdown}\n`,
    )
  }

  atomicWritePrivate(digestPath, sections.join('\n'))
  return digestPath
}

export function writeDreamStage1Notes(
  dataDir: string,
  botId: string,
  dateKey: string,
  sections: readonly string[],
): string {
  const notesPath = join(dataDir, 'dreaming', botId, 'stage1-notes.md')
  const content = [`# Dreaming Stage 1 Notes (${dateKey})`, '', ...sections].join('\n')
  atomicWritePrivate(notesPath, content)
  return notesPath
}

export function writeDreamMemoryAudit(
  dataDir: string,
  bot: LarkBotConfig,
  entries: ReturnType<MemoryService['list']>,
  nowMs: number,
  options: {
    readonly repoDiffs?: readonly RepoRemoteDiffSnapshot[]
    readonly memorySoftLimit?: number
  } = {},
): string {
  const auditPath = join(dataDir, 'dreaming', bot.id, 'memory-audit.md')
  const report = renderMemoryAuditReport({
    botId: bot.id,
    botName: bot.name,
    entries,
    nowMs,
    ...(options.repoDiffs ? { repoDiffs: options.repoDiffs } : {}),
    ...(options.memorySoftLimit !== undefined ? { memorySoftLimit: options.memorySoftLimit } : {}),
  })
  atomicWritePrivate(auditPath, report)
  return auditPath
}

export function writeDreamListenerRuleWeeklyReport(
  host: DreamArtifactWriterHost,
  bot: LarkBotConfig,
  nowMs: number,
):
  | {
      readonly path: string
      readonly rulesEvaluated: number
      readonly diagnoses: readonly ListenerRuleWeeklyDiagnosis[]
    }
  | undefined {
  if (typeof host.store.queryWeeklyListenerComparison !== 'function') return undefined
  const weekly = host.store.queryWeeklyListenerComparison(bot.id, nowMs)
  if (weekly.current.rules.length === 0) return undefined

  const groupsByChatId = new Map(host.store.listGroups(bot.id).map((g) => [g.chatId, g]))
  const rules: ListenerRuleWeeklyMetric[] = weekly.current.rules.map((r) => {
    const grp = groupsByChatId.get(r.chatId)
    const effectiveRouter = grp ? resolveEffectiveRouterConfig(bot, grp) : undefined
    return {
      key: r.key,
      chatId: r.chatId,
      chatName: r.chatName,
      ruleName: r.ruleName,
      kind: r.kind,
      enabled: r.enabled,
      hits: r.hits,
      replied: r.replied,
      silentSkipped: r.silentSkipped,
      triageSilent: r.triageSilent,
      workerSilent: r.workerSilent,
      errors: r.errors,
      replyRate: r.replyRate,
      silentRate: r.silentRate,
      totalTokens: r.totalTokens,
      avgLatencyMs: r.avgLatencyMs,
      p50LatencyMs: r.p50LatencyMs,
      p95LatencyMs: r.p95LatencyMs,
      repliedAvgLatencyMs: r.repliedAvgLatencyMs,
      silentAvgLatencyMs: r.silentAvgLatencyMs,
      latencySamples: r.latencySamples,
      ...(grp && r.kind === 'group'
        ? {
            config: {
              scope: grp.listener.scope,
              mentionFilter: grp.listener.mentionFilter,
              debounceSeconds: grp.listener.debounceSeconds,
              allowSilentEmptyReply: grp.listener.allowSilentEmptyReply,
              sessionMode: grp.listener.sessionMode,
              replyMode: grp.listener.replyMode,
              includeKeywords: grp.listener.includeKeywords,
              excludeKeywords: grp.listener.excludeKeywords,
              routerEnabled: Boolean(effectiveRouter?.enabled),
            },
          }
        : {}),
    }
  })

  const rendered = renderListenerRuleWeeklyReport({
    botId: bot.id,
    botName: bot.name,
    nowMs,
    fromMs: weekly.fromMs,
    toMs: weekly.toMs,
    totalHits: weekly.current.totalHits,
    totalReplied: weekly.current.totalReplied,
    totalSilentSkipped: weekly.current.totalSilentSkipped,
    totalTriageSilent: weekly.current.totalTriageSilent,
    totalWorkerSilent: weekly.current.totalWorkerSilent,
    totalErrors: weekly.current.totalErrors,
    silentRate: weekly.current.silentRate,
    p50LatencyMs: weekly.current.p50LatencyMs,
    p95LatencyMs: weekly.current.p95LatencyMs,
    totalTokens: weekly.current.totalTokens,
    prevHits: weekly.previous.totalHits,
    prevSilentRate: weekly.previous.silentRate,
    rules,
  })

  const reportPath = join(host.dataDir, 'dreaming', bot.id, 'listener-rules-weekly.md')
  atomicWritePrivate(reportPath, rendered.markdown)
  return {
    path: reportPath,
    rulesEvaluated: rules.length,
    diagnoses: rendered.diagnoses,
  }
}

export function appendDreamRuleReflectionOutcome(
  reportPath: string,
  dateKey: string,
  llmReply: string,
): void {
  const trimmed = llmReply.trim()
  if (!trimmed) return
  try {
    const base = existsSync(reportPath) ? readFileSync(reportPath, 'utf8').trimEnd() : ''
    const updated = `${base}\n\n## 3. Auto-Dream 反思与调优建议 (${dateKey})\n\n${trimmed}\n`
    atomicWritePrivate(reportPath, updated)
  } catch {
    // Best-effort report enrichment.
  }
}

export async function writeDreamOpenLoopsSnapshot(
  host: DreamArtifactWriterHost,
  input: {
    readonly bot: LarkBotConfig
    readonly dateKey: string
    readonly nowMs: number
    readonly activeDirs: readonly string[]
    readonly preparedItems: readonly PreparedDigestItem[]
  },
): Promise<string> {
  const { bot, dateKey, nowMs, activeDirs, preparedItems } = input
  const snapshotPath = join(host.dataDir, 'dreaming', bot.id, 'open-loops-snapshot.md')
  const cutoffMs = nowMs - RECENT_LOOP_WINDOW_MS

  const allReminders = host.store.listReminders?.('all') ?? []
  const botReminders = allReminders.filter((r) => r.origin.botId === bot.id)
  const activeReminders = botReminders.filter(
    (r) => r.status === 'scheduled' || r.status === 'pending_confirm' || r.status === 'running',
  )
  const recentErrorOrReminded = botReminders
    .filter(
      (r) =>
        r.status === 'archived' &&
        (r.archivedAtMs ?? r.updatedAtMs) >= cutoffMs &&
        (r.resolution === 'error' || r.resolution === 'reminded'),
    )
    .slice(0, 12)

  const worktrees = await inspectAllActiveWorktrees(activeDirs)
  const interruptedItems = preparedItems.filter((item) => item.digest.wasInterrupted)
  const recentErrorEvents = (host.store.listEvents?.() ?? [])
    .filter((e) => e.botId === bot.id && e.kind === 'error' && e.timestampMs >= cutoffMs)
    .slice(0, 10)

  const lines: string[] = [
    `# Open Loops & Live Workspace Snapshot (${dateKey})`,
    '',
    `- 智能体：${bot.name} (\`${bot.id}\`)`,
    `- 快照生成时间：${formatLocalDateTime(new Date(nowMs))}`,
    '',
    '## 1. 当前已有活跃提醒（创建前务必去重，勿重复建单）',
  ]

  if (activeReminders.length === 0) {
    lines.push('- 当前无活跃提醒。')
  } else {
    for (const r of activeReminders.slice(0, 25)) {
      const target =
        r.origin.chatType === 'p2p'
          ? `私聊:${r.origin.userName || r.origin.userOpenId || ''}`
          : `群:${r.origin.chatName || r.origin.chatId || ''}`
      const owners = r.mentions.map((m) => `${m.name || m.openId}(${m.openId})`).join('、')
      const threadNote = r.origin.replyToMessageId ? ` · reply_to=${r.origin.replyToMessageId}` : ''
      const wtNote = r.worktree ? ` · branch=${r.worktree.branch}` : ''
      lines.push(
        `- \`${r.id}\` [${r.status}] **${r.title}** · 触发 ${formatLocalDateTime(new Date(r.scheduledAt))} · ${target}${threadNote}${owners ? ` · 负责人 ${owners}` : ''}${wtNote}`,
      )
    }
  }

  lines.push('', '## 2. 近 48h 异常或已触发提醒（检查是否遗留未闭环）')
  if (recentErrorOrReminded.length === 0) {
    lines.push('- 近期无异常或需复查提醒。')
  } else {
    for (const r of recentErrorOrReminded) {
      lines.push(
        `- \`${r.id}\` [${r.resolution}] **${r.title}** · ${r.origin.chatName || r.origin.chatId || r.origin.userName || ''} · 结果：${(r.resultSummary || '无摘要').slice(0, 120)}`,
      )
    }
  }

  lines.push('', '## 3. 活跃工作区未清理 `.worktrees/` 分支')
  if (worktrees.length === 0) {
    lines.push('- 当前活跃仓库下无残留 `.worktrees/` 分支。')
  } else {
    for (const wt of worktrees.slice(0, 15)) {
      const dirtyNote = wt.dirtyFiles > 0 ? `（含 ${wt.dirtyFiles} 处未提交改动）` : '（工作区干净）'
      lines.push(`- 分支 \`${wt.branch}\` · 路径 \`${wt.worktreePath}\` ${dirtyNote}`)
    }
  }

  lines.push('', '## 4. 近期中断会话与异常事件')
  if (interruptedItems.length === 0 && recentErrorEvents.length === 0) {
    lines.push('- 无近期中断会话或报错记录。')
  } else {
    for (const item of interruptedItems.slice(0, 10)) {
      const ms = item.session
      const chatLabel = host.store.resolveChatName(ms.botId, ms.chatId) || ms.chatId
      const owners = item.digest.participants.map((p) => `${p.name}(${p.openId})`).join('、')
      lines.push(
        `- [曾中断会话] \`${ms.sessionId}\` · chat_id=${ms.chatId} (${chatLabel})${item.digest.rootMessageId ? ` · thread_reply_to=${item.digest.rootMessageId}` : ''}${owners ? ` · 成员 ${owners}` : ''}`,
      )
    }
    for (const ev of recentErrorEvents) {
      lines.push(
        `- [异常日志 ${formatLocalDateTime(new Date(ev.timestampMs))}] ${ev.chatName || ev.chatId || ''} · ${ev.summary.slice(0, 140)}`,
      )
    }
  }

  lines.push('')
  atomicWritePrivate(snapshotPath, lines.join('\n'))
  return snapshotPath
}

export function appendDreamJournalEntry(
  dataDir: string,
  input: {
    readonly bot: LarkBotConfig
    readonly dateKey: string
    readonly finishedMs: number
    readonly durationMs: number
    readonly sessionsProcessed: number
    readonly memoryStats?: LarkMemoryMutationStats
    readonly proactiveStats: LarkDreamProactiveStats
    readonly createdReminders: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly scheduledAt: string
    }>
    readonly updatedReminders?: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly scheduledAt: string
    }>
    readonly stageSummaries: readonly string[]
  },
): void {
  try {
    const journalPath = join(dataDir, 'dreaming', input.bot.id, 'DREAMS.md')
    const header = `# Dreaming Journal — ${input.bot.name} (${input.bot.id})\n\n> Auto-Dream 离线整理复盘日志（按时间倒序保留最近 ${MAX_JOURNAL_ENTRIES} 次）。\n`
    const memBadge = formatMemoryStatsBadge(input.memoryStats) || '无记忆变更'
    const durationSec = Math.max(1, Math.round(input.durationMs / 1000))
    const updatedCount = input.proactiveStats.remindersUpdated ?? 0
    const updatedRemPart = updatedCount > 0 ? ` · 更新提醒 ${updatedCount} 条` : ''
    const entryLines: string[] = [
      `## ${input.dateKey} · ${formatLocalDateTime(new Date(input.finishedMs))}`,
      '',
      `- 覆盖：整理 ${input.sessionsProcessed} 个会话（${input.proactiveStats.batchesRun} 批，剩余积压 ${input.proactiveStats.backlogRemaining}）· 耗时 ${durationSec}s`,
      `- 产出：记忆（${memBadge}）· 深度验真 ${input.proactiveStats.deepConsolidated ? '是' : '否'} · 前瞻盘点 ${input.proactiveStats.openLoopsAudited ? '是' : '否'} · 新建提醒 ${input.proactiveStats.remindersCreated} 条${updatedRemPart} · 新建隔离分支 ${input.proactiveStats.worktreesCreated} 个`,
      ...(input.proactiveStats.stageSessions && input.proactiveStats.stageSessions.length > 0
        ? [
            `- 独立阶段会话：${input.proactiveStats.stageSessions
              .map((s) => `${s.label} ${formatStageDurationCompact(s.durationMs)} (\`${s.sessionId}\`)`)
              .join(' · ')}`,
          ]
        : []),
      ...(input.proactiveStats.skippedStages && input.proactiveStats.skippedStages.length > 0
        ? [
            `- 跳过阶段：${input.proactiveStats.skippedStages
              .map((s) => `${s.label}（${s.detail}）`)
              .join(' · ')}`,
          ]
        : []),
      ...(input.proactiveStats.ruleReflectionRan
        ? [
            `- 周度监听规则反思：评估 ${input.proactiveStats.rulesEvaluated ?? 0} 条规则（识别 ${input.proactiveStats.ruleSuggestionsCount ?? 0} 项诊断）${input.proactiveStats.ruleReflectionSummary ? ` · ${input.proactiveStats.ruleReflectionSummary}` : ''}`,
          ]
        : []),
    ]
    if (input.createdReminders.length > 0) {
      entryLines.push('- 新建提醒：')
      for (const r of input.createdReminders) {
        entryLines.push(
          `  - \`${r.id}\` **${r.title}**（触发 ${formatLocalDateTime(new Date(r.scheduledAt))}）`,
        )
      }
    }
    if (input.updatedReminders && input.updatedReminders.length > 0) {
      entryLines.push('- 更新提醒：')
      for (const r of input.updatedReminders) {
        entryLines.push(
          `  - \`${r.id}\` **${r.title}**（触发 ${formatLocalDateTime(new Date(r.scheduledAt))}）`,
        )
      }
    }
    if (input.stageSummaries.length > 0) {
      entryLines.push(
        '- 摘要：',
        ...input.stageSummaries.map((s) => `  > ${s.replace(/\s+/g, ' ').trim().slice(0, 320)}`),
      )
    }
    const newSection = entryLines.join('\n')

    let existingSections: string[] = []
    if (existsSync(journalPath)) {
      const raw = readFileSync(journalPath, 'utf8')
      const idx = raw.indexOf('\n## ')
      if (idx >= 0) {
        existingSections = raw
          .slice(idx + 1)
          .split(/\n(?=## )/)
          .map((s) => s.trim())
          .filter(Boolean)
      }
    }
    const combined = [newSection, ...existingSections].slice(0, MAX_JOURNAL_ENTRIES)
    atomicWritePrivate(journalPath, `${header}\n${combined.join('\n\n')}\n`)
  } catch {
    // Journal output is best-effort and must never fail a completed Dreaming run.
  }
}

/**
 * Ensures an existing `DREAMS.md` never exceeds `maxEntries` `## ` sections even when
 * edited externally or carried over from older releases.
 */
export function trimDreamJournalFile(
  journalPath: string,
  maxEntries = MAX_DREAM_JOURNAL_ENTRIES,
): boolean {
  if (!existsSync(journalPath)) return false
  const raw = readFileSync(journalPath, 'utf8')
  const idx = raw.indexOf('\n## ')
  if (idx < 0) return false
  const headerPart = raw.slice(0, idx).trimEnd()
  const sections = raw
    .slice(idx + 1)
    .split(/\n(?=## )/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (sections.length <= maxEntries) return false
  const kept = sections.slice(0, Math.max(1, maxEntries))
  atomicWritePrivate(journalPath, `${headerPart}\n\n${kept.join('\n\n')}\n`)
  return true
}

/**
 * Cleans extraneous temporary drafts/scripts under `<dataDir>/dreaming/<botId>/` outside the
 * standard allowlisted artifact files and enforces the rolling 30-entry `DREAMS.md` cap.
 */
export function cleanupDreamingArtifactsDir(
  dataDir: string,
  botId: string,
): { readonly removedEntries: readonly string[]; readonly journalTrimmed: boolean } {
  const dreamDir = join(dataDir, 'dreaming', botId)
  if (!existsSync(dreamDir)) {
    return { removedEntries: [], journalTrimmed: false }
  }
  const removedEntries: string[] = []
  try {
    for (const dirent of readdirSync(dreamDir, { withFileTypes: true })) {
      if (STANDARD_DREAMING_ARTIFACT_FILES.has(dirent.name)) continue
      try {
        rmSync(join(dreamDir, dirent.name), { recursive: true, force: true })
        removedEntries.push(dirent.name)
      } catch {
        // Best-effort cleanup of individual scratch artifact.
      }
    }
  } catch {
    // Ignore unreadable directory errors.
  }
  let journalTrimmed = false
  try {
    journalTrimmed = trimDreamJournalFile(join(dreamDir, 'DREAMS.md'))
  } catch {
    // Best-effort journal rolling cap.
  }
  return { removedEntries, journalTrimmed }
}
