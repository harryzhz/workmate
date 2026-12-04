import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { TurnSilenceTracker } from './turn-silence.js'
import {
  DEFAULT_DREAMING_MAX_CHARS_PER_SESSION,
  DEFAULT_DREAMING_MAX_DURATION_MINUTES,
  DEFAULT_DREAMING_MAX_REMINDERS_PER_RUN,
  DEFAULT_DREAMING_MAX_SESSIONS_PER_RUN,
  DEFAULT_DREAMING_MEMORY_SOFT_LIMIT,
  composeDreamDeepConsolidationPrompt,
  composeDreamExecutionPrompt,
  composeDreamProactivePrompt,
  detectDreamingMemoryWriteFailure,
  expandWorkingDir,
  extractLarkContextMeta,
  extractPureUserIntent,
  findNextWorkday,
  isNonWorkday,
  normalizeReplyText,
  renderListenerRuleWeeklyReport,
  renderMemoryAuditReport,
  resolveEffectiveRouterConfig,
  resolveEffectiveWorkingDir,
  resolveEffectiveWorkspaceName,
  truncateSessionTranscriptHeadTail,
  type LarkBotConfig,
  type LarkDreamProactiveStats,
  type LarkDreamStageSession,
  type LarkMemoryEntry,
  type LarkMemoryMutationStats,
  type ListenerRuleWeeklyDiagnosis,
  type ListenerRuleWeeklyMetric,
  type RepoRemoteCommitSummary,
  type RepoRemoteDiffSnapshot,
} from '@workmate/channel-lark'
import type { MemoryService } from './memory-service.js'
import type { DreamingReminderBudgetTracker, ProactiveReminderService } from './reminder-service.js'
import type { RuntimeCatalog } from './runtime-catalog.js'
import {
  buildRuntimeConcurrencyKey,
  type ConcurrencyLease,
  type RuntimeConcurrencyLimiter,
} from './runtime-concurrency.js'
import type { LarkBridgeStore } from './store.js'
import {
  LARK_ORIGIN_RECORD_TYPE,
  type LarkDreamRunState,
  type LarkManagedSession,
} from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

const execFileAsync = promisify(execFile)

const TICK_INTERVAL_MS = 60_000
const MAX_SESSIONS_PER_BATCH = 15
const MAX_BATCH_DIGEST_CHARS = 75_000
const READ_EVENTS_PAGE_SIZE = 200
const MAX_EVENTS_PER_SESSION = 2000
const MAX_USER_LINE_CHARS = 900
const MAX_AGENT_LINE_CHARS = 1200
const MAX_DREAM_NOTE_CHARS = 220
const MAX_JOURNAL_ENTRIES = 30
const GIT_INSPECT_TIMEOUT_MS = 3_000
const GIT_FETCH_TIMEOUT_MS = 8_000
const MAX_AUDIT_REPOS = 12
const MAX_REMOTE_COMMITS_PER_REPO = 25
const MAX_CHANGED_FILES_PER_REPO = 120
const RECENT_LOOP_WINDOW_MS = 48 * 60 * 60_000
const WEEKLY_RULE_REFLECTION_INTERVAL_MS = 7 * 24 * 60 * 60_000
const MAX_RULE_REFLECTION_SUMMARY_CHARS = 280
const REPO_SCAN_SKIP_DIRS = new Set([
  '.git',
  '.worktrees',
  '.workmate',
  '.local',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
])

export interface DreamingHost {
  readonly ctx: Context
  readonly dataDir: string
  readonly store: LarkBridgeStore
  readonly memory?: MemoryService
  readonly getReminders?: () => ProactiveReminderService | undefined
  readonly runtimes: RuntimeCatalog
  readonly workspaces: WorkspaceGrouping
  readonly runtimeLimiter?: RuntimeConcurrencyLimiter
  readonly shutdownSignal?: AbortSignal
  readonly onActivityChange?: () => void
  runTurn(agent: Agent, content: ContentBlock[]): Promise<string>
}

function atomicWritePrivate(filePath: string, content: string): void {
  const dir = join(filePath, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmpPath, 0o600)
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
  }
  renameSync(tmpPath, filePath)
}

function stripMarkdownForSummary(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(?:^|\s)-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatMemoryStatsBadge(stats?: LarkMemoryMutationStats): string {
  if (!stats) return ''
  const parts: string[] = []
  if (stats.created > 0) parts.push(`新增 ${stats.created}`)
  if (stats.updated > 0) parts.push(`更新 ${stats.updated}`)
  if (stats.superseded > 0) parts.push(`纠偏 ${stats.superseded}`)
  if (stats.archived > 0) parts.push(`归档 ${stats.archived}`)
  if (stats.verified && stats.verified > 0) parts.push(`核验 ${stats.verified}`)
  return parts.join(' · ')
}

function formatProactiveStatsBadge(stats?: LarkDreamProactiveStats): string {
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
  return parts.join(' · ')
}

function formatStageDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1s'
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`
  const mins = Math.floor(ms / 60_000)
  const remSec = Math.round((ms % 60_000) / 1000)
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
}

function extractRuleReflectionSummary(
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

function formatDateKey(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function formatLocalDateTime(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}`
}

function parseMinutesOfDay(hhmm: string): number | undefined {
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

interface SessionParticipant {
  readonly openId: string
  readonly name: string
}

interface SessionDigestEntry {
  readonly markdown: string
  readonly hasSubstantiveAgentReply: boolean
  readonly fingerprint: string
  readonly rootMessageId?: string
  readonly participants: readonly SessionParticipant[]
  readonly wasInterrupted: boolean
}

interface PreparedDigestItem {
  readonly session: LarkManagedSession
  readonly digest: SessionDigestEntry
  readonly workingDir?: string
  readonly duplicateCount: number
  readonly foldedSessionIds: readonly string[]
}

interface PreparedDreamBatch {
  readonly selected: readonly PreparedDigestItem[]
  readonly consumedSessionIds: readonly string[]
  readonly skippedNoiseSessionIds: readonly string[]
  readonly backlogRemaining: number
  readonly activeWorkingDirs: readonly string[]
}

interface WorktreeInspectItem {
  readonly repoDir: string
  readonly worktreePath: string
  readonly branch: string
  readonly dirtyFiles: number
}

function normalizeFingerprint(raw: string): string {
  return raw
    .replace(/\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?\b/g, '<ts>')
    .replace(/\b\d+(\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

function triggerPriorityTier(trigger?: string): number {
  if (
    trigger === 'p2p' ||
    trigger === 'mention' ||
    trigger === 'active-thread' ||
    trigger === 'substitute'
  ) {
    return 0
  }
  return 1
}

function summarizeSessionEvents(
  events: readonly SessionEvent[],
  maxCharsPerSession: number,
): SessionDigestEntry {
  const lines: string[] = []
  let firstUserText = ''
  let substantiveAgentCount = 0
  let silenceTracker = new TurnSilenceTracker()
  let currentTurnAgentLines: string[] = []
  let rootMessageId: string | undefined
  let wasInterrupted = false
  const participants = new Map<string, string>()

  const rememberParticipant = (openId?: string, name?: string) => {
    const id = openId?.trim()
    if (!id) return
    const cleanName = name?.trim() || participants.get(id) || ''
    participants.set(id, cleanName)
  }

  const flushTurn = () => {
    if (!silenceTracker.silencedByTool && currentTurnAgentLines.length > 0) {
      substantiveAgentCount += currentTurnAgentLines.length
      lines.push(...currentTurnAgentLines)
    }
    silenceTracker = new TurnSilenceTracker()
    currentTurnAgentLines = []
  }

  for (const ev of events) {
    if (ev.type === 'turn/start') {
      flushTurn()
      continue
    }
    if (ev.type === 'tool/call') {
      silenceTracker.observeToolCall(ev)
      continue
    }
    if (ev.type === 'tool/result') {
      silenceTracker.observeToolResult(ev)
      continue
    }
    if (ev.type === 'user/message') {
      flushTurn()
      const blocks = (ev.data as { content?: ReadonlyArray<{ type?: string; text?: string }> }).content ?? []
      const raw = blocks
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!)
        .join('\n')
      const ctxMeta = extractLarkContextMeta(raw)
      if (!rootMessageId) {
        rootMessageId = ctxMeta.threadId || ctxMeta.messageId
      }
      if (ctxMeta.senderOpenId) {
        rememberParticipant(ctxMeta.senderOpenId, ctxMeta.senderName)
      }
      for (const peer of ctxMeta.peerMentions) {
        rememberParticipant(peer.openId, peer.name)
      }
      const clean = extractPureUserIntent(raw)
      if (clean && clean !== '[空消息]') {
        if (!firstUserText) firstUserText = clean
        const speakerLabel = ctxMeta.senderName
          ? ctxMeta.senderOpenId
            ? `User [${ctxMeta.senderName} | open_id=${ctxMeta.senderOpenId}]`
            : `User [${ctxMeta.senderName}]`
          : ctxMeta.senderOpenId
            ? `User [open_id=${ctxMeta.senderOpenId}]`
            : 'User'
        lines.push(`- **${speakerLabel}**: ${clean.slice(0, MAX_USER_LINE_CHARS)}`)
      }
      continue
    }
    if (ev.type === 'assistant/message') {
      const msgData = ev.data as {
        interrupted?: boolean
        message?: { content?: ReadonlyArray<{ type?: string; text?: string }> }
      }
      if (msgData.interrupted) {
        wasInterrupted = true
        continue
      }
      const content = msgData.message?.content ?? []
      if (content.some((b) => b.type === 'tool-call')) continue
      const rawText = content
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text!.trim())
        .filter(Boolean)
        .join('\n')
      const cleanAgentText = normalizeReplyText(rawText, { allowSilentSentinel: true })
      if (cleanAgentText) {
        currentTurnAgentLines.push(`- **Agent**: ${cleanAgentText.slice(0, MAX_AGENT_LINE_CHARS)}`)
      }
    }
  }
  flushTurn()

  const markdown = truncateSessionTranscriptHeadTail(lines, maxCharsPerSession)
  const participantList: SessionParticipant[] = [...participants.entries()].map(([openId, name]) => ({
    openId,
    name: name || openId,
  }))

  return {
    markdown,
    hasSubstantiveAgentReply: substantiveAgentCount > 0,
    fingerprint: firstUserText ? normalizeFingerprint(firstUserText) : '',
    ...(rootMessageId ? { rootMessageId } : {}),
    participants: participantList,
    wasInterrupted,
  }
}

function splitPreparedIntoBatches(items: readonly PreparedDigestItem[]): PreparedDigestItem[][] {
  if (items.length === 0) return []
  const batches: PreparedDigestItem[][] = []
  let current: PreparedDigestItem[] = []
  let currentChars = 0

  for (const item of items) {
    const itemChars = item.digest.markdown.length + 220
    const wouldOverflow =
      current.length > 0 &&
      (current.length >= MAX_SESSIONS_PER_BATCH || currentChars + itemChars > MAX_BATCH_DIGEST_CHARS)
    if (wouldOverflow) {
      batches.push(current)
      current = []
      currentChars = 0
    }
    current.push(item)
    currentChars += itemChars
  }
  if (current.length > 0) batches.push(current)
  return batches
}

async function inspectRepoWorktrees(repoDir: string): Promise<WorktreeInspectItem[]> {
  if (!repoDir || !existsSync(repoDir)) return []
  try {
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoDir,
      timeout: GIT_INSPECT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
    const blocks = stdout.trim().split(/\n\s*\n/)
    const items: WorktreeInspectItem[] = []
    for (const block of blocks) {
      let wtPath = ''
      let branch = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim()
        else if (line.startsWith('branch ')) branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim()
      }
      if (!wtPath || !wtPath.includes(`${join('.worktrees', '')}`) && !wtPath.includes('/.worktrees/') && !wtPath.includes('\\.worktrees\\')) {
        continue
      }
      let dirtyFiles = 0
      try {
        const st = await execFileAsync('git', ['status', '--porcelain'], {
          cwd: wtPath,
          timeout: GIT_INSPECT_TIMEOUT_MS,
          maxBuffer: 128 * 1024,
        })
        dirtyFiles = st.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean).length
      } catch {
        // Ignore individual worktree status failures.
      }
      items.push({
        repoDir,
        worktreePath: wtPath,
        branch: branch || basename(wtPath),
        dirtyFiles,
      })
    }
    return items
  } catch {
    return []
  }
}

async function inspectAllActiveWorktrees(dirs: readonly string[]): Promise<WorktreeInspectItem[]> {
  const uniqueDirs = Array.from(new Set(dirs.map((d) => expandWorkingDir(d) || d.trim()).filter(Boolean)))
  const seenWorktrees = new Set<string>()
  const out: WorktreeInspectItem[] = []
  for (const dir of uniqueDirs) {
    const list = await inspectRepoWorktrees(dir)
    for (const item of list) {
      if (seenWorktrees.has(item.worktreePath)) continue
      seenWorktrees.add(item.worktreePath)
      out.push(item)
    }
  }
  return out
}

function isGitRepoDir(dir: string): boolean {
  if (!dir) return false
  try {
    return existsSync(join(dir, '.git'))
  } catch {
    return false
  }
}

/**
 * Discovers Git repositories relevant to Stage 2 Deep Sleep verification:
 * includes direct seed directories, workspace-scoped memory directories, and
 * up-to-depth-2 child repos under seed directories whose name is referenced
 * by active memories (or directly nested under a non-git workspace root).
 */
export function discoverAuditGitRepos(
  seedDirs: readonly string[],
  entries: readonly LarkMemoryEntry[],
): string[] {
  const cleanDir = (raw: string): string => (expandWorkingDir(raw) || raw.trim()).replace(/\/+$/, '')
  const directSeeds = new Set<string>()
  for (const raw of seedDirs) {
    const d = cleanDir(raw)
    if (d && existsSync(d)) directSeeds.add(d)
  }
  for (const entry of entries) {
    if (entry.status !== 'active' || entry.scope !== 'workspace') continue
    const d = cleanDir(entry.scopeId)
    if (d && existsSync(d)) directSeeds.add(d)
  }

  const memoryCorpus = entries
    .filter((e) => e.status === 'active')
    .map((e) => `${e.title} ${e.content} ${e.tags.join(' ')} ${e.scopeId}`)
    .join('\n')
    .toLowerCase()

  const found = new Set<string>()
  const addRepo = (dir: string) => {
    const norm = cleanDir(dir)
    if (!norm || found.has(norm) || found.size >= MAX_AUDIT_REPOS) return
    found.add(norm)
  }

  // Pass 1: direct seed repos (highest priority)
  for (const dir of directSeeds) {
    if (isGitRepoDir(dir)) addRepo(dir)
  }

  // Pass 2: depth 1-2 child git repos referenced by active memories (or direct child of non-git workspace root)
  const scanChildren = (parent: string, depth: number) => {
    if (depth > 2 || found.size >= MAX_AUDIT_REPOS) return
    let dirents
    try {
      dirents = readdirSync(parent, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of dirents) {
      if (!d.isDirectory() || d.name.startsWith('.') || REPO_SCAN_SKIP_DIRS.has(d.name)) continue
      const childPath = join(parent, d.name)
      if (isGitRepoDir(childPath)) {
        const lowerName = d.name.toLowerCase()
        if (
          memoryCorpus.includes(lowerName) ||
          (depth === 1 && !isGitRepoDir(parent) && directSeeds.has(parent))
        ) {
          addRepo(childPath)
        }
        continue
      }
      if (depth < 2) {
        scanChildren(childPath, depth + 1)
      }
    }
  }

  for (const dir of directSeeds) {
    scanChildren(dir, 1)
  }

  return [...found]
}

async function resolveRemoteDefaultRef(repoDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { cwd: repoDir, timeout: GIT_INSPECT_TIMEOUT_MS },
    )
    const ref = stdout.trim()
    if (ref) return ref
  } catch {
    // Fall through to common default branch probes.
  }
  for (const candidate of ['origin/main', 'origin/master']) {
    try {
      await execFileAsync('git', ['rev-parse', '--verify', '--quiet', candidate], {
        cwd: repoDir,
        timeout: GIT_INSPECT_TIMEOUT_MS,
      })
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  return 'HEAD'
}

/**
 * Performs a strictly read-only remote sync (`git fetch --quiet origin`) and extracts
 * recent remote commits, changed files, and local-HEAD lag without mutating the working tree.
 */
export async function inspectRepoRemoteDiff(
  repoDir: string,
  sinceMs: number,
): Promise<RepoRemoteDiffSnapshot | undefined> {
  if (!repoDir || !existsSync(repoDir)) return undefined

  let localHead = ''
  try {
    const res = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoDir,
      timeout: GIT_INSPECT_TIMEOUT_MS,
    })
    localHead = res.stdout.trim()
    if (!localHead) return undefined
  } catch {
    return undefined
  }

  let fetchStatus: 'ok' | 'offline_fallback' = 'offline_fallback'
  try {
    await execFileAsync('git', ['fetch', '--quiet', 'origin'], {
      cwd: repoDir,
      timeout: GIT_FETCH_TIMEOUT_MS,
      maxBuffer: 128 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    fetchStatus = 'ok'
  } catch {
    // Offline, auth-less, or local-only repo: degrade cleanly without failing Dreaming.
  }

  const remoteRef = await resolveRemoteDefaultRef(repoDir)
  let remoteHead = localHead
  try {
    const res = await execFileAsync('git', ['rev-parse', '--short', remoteRef], {
      cwd: repoDir,
      timeout: GIT_INSPECT_TIMEOUT_MS,
    })
    remoteHead = res.stdout.trim() || localHead
  } catch {
    remoteHead = localHead
  }

  let behindCount = 0
  if (remoteRef !== 'HEAD') {
    try {
      const res = await execFileAsync('git', ['rev-list', '--count', `HEAD..${remoteRef}`], {
        cwd: repoDir,
        timeout: GIT_INSPECT_TIMEOUT_MS,
      })
      behindCount = Math.max(0, Number.parseInt(res.stdout.trim(), 10) || 0)
    } catch {
      behindCount = 0
    }
  }

  const sinceIso = new Date(sinceMs).toISOString()
  const commits: RepoRemoteCommitSummary[] = []
  try {
    const res = await execFileAsync(
      'git',
      [
        'log',
        remoteRef,
        `--since=${sinceIso}`,
        `--max-count=${MAX_REMOTE_COMMITS_PER_REPO}`,
        '--format=%h%x1f%cs%x1f%s',
      ],
      { cwd: repoDir, timeout: GIT_INSPECT_TIMEOUT_MS, maxBuffer: 256 * 1024 },
    )
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const [hash = '', dateIso = '', ...rest] = trimmed.split('\x1f')
      const subject = rest.join(' ').trim()
      if (hash && subject) {
        commits.push({ hash, dateIso, subject })
      }
    }
  } catch {
    // Best-effort commit summary.
  }

  const changedFileSet = new Set<string>()
  const addChangedLines = (raw: string) => {
    for (const line of raw.split('\n')) {
      const clean = line.trim()
      if (!clean) continue
      changedFileSet.add(clean)
      if (changedFileSet.size >= MAX_CHANGED_FILES_PER_REPO) break
    }
  }

  try {
    const res = await execFileAsync(
      'git',
      [
        'log',
        remoteRef,
        `--since=${sinceIso}`,
        `--max-count=${MAX_REMOTE_COMMITS_PER_REPO}`,
        '--name-only',
        '--pretty=format:',
      ],
      { cwd: repoDir, timeout: GIT_INSPECT_TIMEOUT_MS, maxBuffer: 512 * 1024 },
    )
    addChangedLines(res.stdout)
  } catch {
    // Best-effort changed files.
  }

  // Also include files changed between a lagging local HEAD and remoteRef even if older than sinceMs.
  if (behindCount > 0 && remoteRef !== 'HEAD' && changedFileSet.size < MAX_CHANGED_FILES_PER_REPO) {
    try {
      const res = await execFileAsync('git', ['diff', '--name-only', `HEAD..${remoteRef}`], {
        cwd: repoDir,
        timeout: GIT_INSPECT_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
      })
      addChangedLines(res.stdout)
    } catch {
      // Best-effort lag diff.
    }
  }

  return {
    repoDir,
    repoName: basename(repoDir) || repoDir,
    remoteRef,
    localHead,
    remoteHead,
    behindCount,
    fetchStatus,
    commits,
    changedFiles: [...changedFileSet],
  }
}

async function collectReposRemoteDiffs(
  repoDirs: readonly string[],
  sinceMs: number,
): Promise<RepoRemoteDiffSnapshot[]> {
  if (repoDirs.length === 0) return []
  const results: Array<RepoRemoteDiffSnapshot | undefined> = new Array(repoDirs.length)
  let cursor = 0
  const concurrency = Math.min(4, repoDirs.length)
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < repoDirs.length) {
        const idx = cursor
        cursor += 1
        results[idx] = await inspectRepoRemoteDiff(repoDirs[idx]!, sinceMs)
      }
    }),
  )
  return results.filter((r): r is RepoRemoteDiffSnapshot => Boolean(r))
}

/**
 * Orchestrates Auto-Dream v2 multi-stage overnight sleep cycles:
 * - Stage 1 (Light Sleep / Drain): head+tail sampled incremental batches with speaker open_id & thread metadata,
 *   advancing watermarks per completed batch so large backlogs drain safely without context overflow.
 * - Stage 2 (Deep Sleep / Rethink): full-library codebase verification, cold-memory curation & SOP synthesis.
 * - Stage 3 & 4 (Prospective Sleep): open-loop audit against live reminders/worktrees/errors, creating strictly
 *   capped daytime follow-up reminders and optional isolated `.worktrees/` pre-fixes.
 */
export class DreamingService {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly runningBots = new Set<string>()
  private readonly activeDreamingSessions = new Map<string, string>()
  private disposed = false
  private dispatchPaused = false

  constructor(private readonly host: DreamingHost) {}

  getActiveCount(): number {
    return this.runningBots.size
  }

  getDreamingIdentityContext(sessionId: string):
    | { readonly kind: 'dreaming'; readonly botId: string }
    | undefined {
    const sid = sessionId.trim()
    if (!sid) return undefined
    const activeBotId = this.activeDreamingSessions.get(sid)
    if (activeBotId) {
      return { kind: 'dreaming', botId: activeBotId }
    }
    const managed = this.host.store.getManagedSession?.(sid)
    if (managed?.trigger === 'dreaming' && managed.botId) {
      return { kind: 'dreaming', botId: managed.botId }
    }
    return undefined
  }

  pauseDispatch(): void {
    this.dispatchPaused = true
  }

  resumeDispatch(): void {
    if (this.disposed) return
    this.dispatchPaused = false
  }

  start(intervalMs = TICK_INTERVAL_MS): void {
    if (intervalMs <= 0) return
    this.timer = setInterval(() => {
      void this.tick()
    }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.disposed = true
    this.activeDreamingSessions.clear()
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async tick(now = new Date()): Promise<void> {
    if (this.disposed || this.dispatchPaused) return
    const dateKey = formatDateKey(now)
    const curMins = now.getHours() * 60 + now.getMinutes()

    for (const bot of this.host.store.listBots()) {
      if (!bot.enabled || !bot.experimental.dreaming.enabled) continue
      if (this.runningBots.has(bot.id)) continue

      const latestState = this.host.store.getDreamState(bot.id)
      if (latestState?.lastCheckedDateKey === dateKey) continue
      const targetMins = parseMinutesOfDay(bot.experimental.dreaming.scheduleTime)
      if (targetMins === undefined) continue
      if (curMins >= targetMins && curMins < targetMins + 30) {
        await this.runForBot(bot.id, { force: false, now })
      }
    }
  }

  async runForBot(
    botId: string,
    options: {
      readonly force?: boolean
      readonly includeRuleReflection?: boolean
      readonly now?: Date
    } = {},
  ): Promise<LarkDreamRunState> {
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`未找到智能体 "${botId}"`)
    if (this.runningBots.has(botId)) {
      throw new Error(`智能体「${bot.name}」正在执行 Dreaming 整理，请稍候`)
    }

    const now = options.now ?? new Date()
    const dateKey = formatDateKey(now)
    const cfg = bot.experimental.dreaming
    const maxCharsPerSession = cfg.maxCharsPerSession ?? DEFAULT_DREAMING_MAX_CHARS_PER_SESSION
    const maxSessionsPerRun = cfg.maxSessionsPerRun ?? DEFAULT_DREAMING_MAX_SESSIONS_PER_RUN
    const maxRemindersPerRun = cfg.maxRemindersPerRun ?? DEFAULT_DREAMING_MAX_REMINDERS_PER_RUN
    const maxDurationMs =
      (cfg.maxDurationMinutes ?? DEFAULT_DREAMING_MAX_DURATION_MINUTES) * 60_000
    const deepConsolidationEnabled = cfg.deepConsolidation !== false
    const weeklyRuleReflectionEnabled = cfg.weeklyRuleReflection !== false

    const prev = this.host.store.getDreamState(botId) ?? {
      botId,
      status: 'idle' as const,
      processedSessionIds: [],
    }
    const processedSet = new Set(prev.processedSessionIds)

    const candidateSessions = this.collectNewSessions(botId, processedSet)
    const prepared = await this.prepareTranscriptBatch(
      bot,
      candidateSessions,
      maxSessionsPerRun,
      maxCharsPerSession,
    )
    const ruleReflectionDue =
      deepConsolidationEnabled &&
      weeklyRuleReflectionEnabled &&
      this.shouldRunWeeklyRuleReflection(bot, prev, now.getTime(), options.includeRuleReflection)

    if (!options.force && prepared.selected.length < cfg.minNewSessions && !ruleReflectionDue) {
      const mergedProcessed =
        prepared.skippedNoiseSessionIds.length > 0
          ? [
              ...prev.processedSessionIds,
              ...prepared.skippedNoiseSessionIds.filter((id) => !processedSet.has(id)),
            ]
          : prev.processedSessionIds
      const skippedSummary = `有效增量会话 ${prepared.selected.length} 个（未达阈值 ${cfg.minNewSessions}），已静默跳过`
      return this.host.store.upsertDreamState({
        ...prev,
        status: 'skipped',
        lastCheckedDateKey: dateKey,
        lastProcessedCount: 0,
        lastSummary: skippedSummary,
        processedSessionIds: mergedProcessed,
      })
    }

    this.runningBots.add(botId)
    this.host.onActivityChange?.()
    this.host.store.upsertDreamState({
      ...prev,
      status: 'running',
      lastCheckedDateKey: dateKey,
      lastSummary: '正在盘点增量会话与代码库并整理记忆…',
    })

    const startedMs = Date.now()
    const deadlineMs = startedMs + maxDurationMs
    const workingDir = expandWorkingDir(bot.defaultWorkingDir) || bot.defaultWorkingDir
    const workspaceName =
      typeof this.host.store.resolveBotWorkspaceName === 'function'
        ? this.host.store.resolveBotWorkspaceName(bot)
        : resolveEffectiveWorkspaceName(bot)
    const effectiveModel = cfg.model?.trim() || bot.model
    const effectiveReasoningEffort = cfg.reasoningEffort?.trim() || bot.reasoningEffort

    const mainSessionId = brandString<SessionId>(`session-${randomUUID()}`)
    let primarySessionId: SessionId = mainSessionId
    let createdMainSession = false
    const mutationTracker = this.host.memory?.beginMutationTracker(bot.id)
    const remindersSvc = this.host.getReminders?.()
    const reminderTracker: DreamingReminderBudgetTracker | undefined =
      remindersSvc?.beginDreamingReminderTracker(mainSessionId, {
        botId: bot.id,
        maxPerRun: maxRemindersPerRun,
      })

    const activeDirs =
      prepared.activeWorkingDirs.length > 0 ? prepared.activeWorkingDirs : [workingDir]
    const initialWorktrees = await inspectAllActiveWorktrees(activeDirs)
    const initialWorktreePaths = new Set(initialWorktrees.map((w) => w.worktreePath))

    // Track watermark incrementally so completed batches survive later errors or budget cutoffs.
    const processedIdsSoFar = new Set(prev.processedSessionIds)
    for (const noiseId of prepared.skippedNoiseSessionIds) {
      processedIdsSoFar.add(noiseId)
    }

    const batches = splitPreparedIntoBatches(prepared.selected)
    const activeMemoryBefore = this.host.memory?.countActiveForBot(bot.id) ?? 0
    const memorySoftLimit = cfg.memorySoftLimit ?? DEFAULT_DREAMING_MEMORY_SOFT_LIMIT
    const runDeepStage =
      deepConsolidationEnabled &&
      ((Boolean(this.host.memory) && (activeMemoryBefore > 0 || prepared.selected.length > 0)) ||
        ruleReflectionDue)
    const runProactiveStage =
      (bot.experimental.proactive.remindersEnabled && maxRemindersPerRun > 0) ||
      bot.experimental.proactive.autoCodeEnabled
    const useStagedMode = runDeepStage || runProactiveStage
    const runStage1 =
      batches.length > 0 || (!ruleReflectionDue || Boolean(options.force))

    let batchesCompleted = 0
    let sessionsProcessedCount = 0
    let deepConsolidated = false
    let openLoopsAudited = false
    let ruleReflectionRan = false
    let rulesEvaluated = 0
    let ruleSuggestionsCount = 0
    let ruleReflectionSummary = ''
    const stageSummaries: string[] = []
    const stage1NotesSections: string[] = []
    const stageSessions: LarkDreamStageSession[] = []
    let lastDigestPath = ''

    try {
      const launch = await this.host.runtimes.resolveAgentLaunch({
        agentPreset: bot.agentPreset,
        ...(bot.runtimeProfileId ? { runtimeProfileId: bot.runtimeProfileId } : {}),
        ...(bot.provider ? { explicitProvider: bot.provider } : {}),
        ...(effectiveModel ? { explicitModel: effectiveModel } : {}),
        ...(effectiveReasoningEffort ? { explicitReasoningEffort: effectiveReasoningEffort } : {}),
        requireNativeModel: true,
      })
      const resolvedModelLabel = launch.model ?? effectiveModel
      const concurrencyKey =
        typeof this.host.runtimes.resolveConcurrencyKey === 'function'
          ? this.host.runtimes.resolveConcurrencyKey(bot.agentPreset, bot.runtimeProfileId)
          : buildRuntimeConcurrencyKey(bot.agentPreset, bot.runtimeProfileId)

      const createDreamAgentHandle = async (sid: SessionId, title: string) => {
        const handle = await this.host.ctx.agents.create({
          sessionId: sid,
          meta: { cwd: workingDir, agentPreset: bot.agentPreset },
          agentOptions: {
            ...(launch.provider ? { provider: launch.provider } : {}),
            ...(launch.model ? { model: launch.model } : {}),
            ...(launch.reasoningEffort ? { reasoningEffort: launch.reasoningEffort } : {}),
          },
          setup: async (agentCtx, agent) => {
            await launch.mountPreset(agentCtx, agent)
            appendPluginRecord(agent.session, LARK_ORIGIN_RECORD_TYPE, {
              botId: bot.id,
              botName: bot.name,
              larkAppId: bot.larkAppId,
              chatId: 'dream:internal',
              workspaceName,
              routeKey: `dream:${bot.id}`,
              trigger: 'dreaming',
            })
          },
        })
        const titleSvc = this.host.ctx.get('sessionTitle' as never) as
          | { rename?: (s: Session, t: string) => unknown }
          | undefined
        try {
          titleSvc?.rename?.(handle.agent.session, title)
        } catch {
          // Best-effort session title.
        }
        return handle
      }

      const runControlledTurn = async (agent: Agent, promptText: string): Promise<string> => {
        const sid = String(agent.session.id)
        this.activeDreamingSessions.set(sid, bot.id)
        let lease: ConcurrencyLease | undefined
        try {
          if (this.host.runtimeLimiter) {
            lease = await this.host.runtimeLimiter.acquire({
              runtimeKey: concurrencyKey,
              priority: 'background',
              ...(this.host.shutdownSignal ? { signal: this.host.shutdownSignal } : {}),
              isAborted: () => this.disposed,
            })
            if (!lease) {
              throw new Error('Dreaming 因服务停止或排空已取消')
            }
          }
          return await this.host.runTurn(agent, [{ type: 'text', text: promptText }])
        } finally {
          this.activeDreamingSessions.delete(sid)
          lease?.release()
        }
      }

      const registerPrimarySession = async (sid: SessionId, runningSummary: string) => {
        primarySessionId = sid
        createdMainSession = true
        await this.host.workspaces.attachSession(workingDir, workspaceName, sid)
        this.host.store.upsertManagedSession?.({
          sessionId: sid,
          botId: bot.id,
          chatId: 'dream:internal',
          routeKey: `dream:${bot.id}`,
          trigger: 'dreaming',
          createdAtMs: startedMs,
          lastActivityMs: Date.now(),
        })
        this.host.store.upsertDreamSession?.({
          sessionId: sid,
          botId: bot.id,
          botName: bot.name,
          workspaceName,
          workingDir,
          agentPreset: bot.agentPreset,
          ...(bot.runtimeProfileId ? { runtimeProfileId: bot.runtimeProfileId } : {}),
          ...(resolvedModelLabel ? { model: resolvedModelLabel } : {}),
          status: 'running',
          dateKey,
          processedCount: prepared.selected.length,
          summary: runningSummary,
          createdAtMs: startedMs,
          lastActivityMs: Date.now(),
        })
        this.host.store.upsertDreamState({
          ...prev,
          status: 'running',
          lastCheckedDateKey: dateKey,
          lastSessionId: sid,
          lastProcessedCount: sessionsProcessedCount,
          lastSummary: runningSummary,
          processedSessionIds: [...processedIdsSoFar],
        })
      }

      /**
       * Executes a single Dreaming stage in its own clean isolated session so Stage 2
       * (Deep Sleep) and Stage 3 (Prospective Sleep) never inherit Stage 1 transcript
       * bloat or suffer from self-confirmation bias.
       */
      const executeIsolatedStageTurn = async (params: {
        readonly stage: LarkDreamStageSession['stage']
        readonly label: string
        readonly sessionTitle: string
        readonly runningSummary: string
        readonly prompt: string
        readonly isPrimary: boolean
      }): Promise<string> => {
        const sid = params.isPrimary
          ? mainSessionId
          : brandString<SessionId>(`session-${randomUUID()}`)
        reminderTracker?.bindSessionId(sid)
        const stageStartMs = Date.now()
        const handle = await createDreamAgentHandle(sid, params.sessionTitle)
        if (params.isPrimary) {
          await registerPrimarySession(sid, params.runningSummary)
        } else {
          this.host.store.upsertDreamState({
            ...prev,
            status: 'running',
            lastCheckedDateKey: dateKey,
            ...(createdMainSession ? { lastSessionId: primarySessionId } : {}),
            lastProcessedCount: sessionsProcessedCount,
            lastSummary: params.runningSummary,
            processedSessionIds: [...processedIdsSoFar],
          })
        }

        let reply = ''
        try {
          reply = await runControlledTurn(handle.agent, params.prompt)
        } finally {
          await handle.dispose().catch(() => {})
        }
        await this.host.workspaces.archiveSession(sid).catch(() => {})
        if (params.isPrimary) {
          this.host.store.markSessionArchived?.(sid)
        }
        stageSessions.push({
          stage: params.stage,
          label: params.label,
          sessionId: sid,
          durationMs: Math.max(0, Date.now() - stageStartMs),
        })
        return reply
      }

      const markBatchConsumed = (batchItems: readonly PreparedDigestItem[]) => {
        for (const item of batchItems) {
          for (const sid of item.foldedSessionIds) {
            processedIdsSoFar.add(sid)
          }
        }
        this.host.store.upsertDreamState({
          ...prev,
          status: 'running',
          lastCheckedDateKey: dateKey,
          ...(createdMainSession ? { lastSessionId: primarySessionId } : {}),
          lastProcessedCount: sessionsProcessedCount,
          lastSummary: `正在执行 Dreaming（已处理 ${sessionsProcessedCount}/${prepared.selected.length} 个会话）…`,
          processedSessionIds: [...processedIdsSoFar],
        })
      }

      const checkBatchWriteIntegrity = (replyText: string, prevMutations: number) => {
        const currentMutations = mutationTracker?.totalMutations() ?? 0
        if (currentMutations === prevMutations) {
          const writeFailure = detectDreamingMemoryWriteFailure(replyText)
          if (writeFailure) {
            throw new Error(`记忆写入未完成：${writeFailure}`)
          }
        }
      }

      // Stage 1 (Light Sleep / Ingest): each batch runs in its own isolated session.
      // When Stage 2 (Deep Sleep) will not run, the final Stage 1 batch serves as the primary session.
      if (runStage1) {
        const stage1Batches: PreparedDigestItem[][] = batches.length > 0 ? batches : [[]]
        for (let idx = 0; idx < stage1Batches.length; idx += 1) {
          if (idx > 0 && Date.now() >= deadlineMs) {
            break
          }
          const batchItems = stage1Batches[idx]!
          const isLastBatch = idx === stage1Batches.length - 1
          const isPrimaryStage1 = !runDeepStage && isLastBatch
          lastDigestPath = this.writeTranscriptDigest(bot.id, dateKey, batchItems)
          const memoryMarkdownPath = this.host.memory?.ensureMarkdownMirror(bot.id, Date.now())
          const activeMemoryCount = this.host.memory?.countActiveForBot(bot.id) ?? 0
          const batchPrompt = composeDreamExecutionPrompt({
            botId: bot.id,
            botName: bot.name,
            workingDir,
            ...(prepared.activeWorkingDirs.length > 0
              ? { activeWorkingDirs: prepared.activeWorkingDirs }
              : {}),
            currentDateIso: dateKey,
            transcriptDigestPath: lastDigestPath,
            ...(memoryMarkdownPath ? { memoryMarkdownPath, activeMemoryCount } : {}),
            sessionCount: batchItems.length,
            config: cfg,
            proactive: bot.experimental.proactive,
            ...(stage1Batches.length > 1
              ? { batchIndex: idx + 1, totalBatches: stage1Batches.length }
              : {}),
            stagedMode: useStagedMode,
          })

          const preMutations = mutationTracker?.totalMutations() ?? 0
          const batchLabel =
            stage1Batches.length > 1
              ? `阶段一 · 增量提炼 ${idx + 1}/${stage1Batches.length}`
              : '阶段一 · 增量提炼'
          const batchTitle =
            stage1Batches.length > 1
              ? `Dreaming · 阶段一 增量提炼 ${idx + 1}/${stage1Batches.length} (${dateKey})`
              : `Dreaming · 阶段一 增量提炼 (${dateKey})`
          const batchReply = await executeIsolatedStageTurn({
            stage: 'ingest',
            label: batchLabel,
            sessionTitle: batchTitle,
            runningSummary: `正在执行 Dreaming ${batchLabel}（${batchItems.length} 个会话）…`,
            prompt: batchPrompt,
            isPrimary: isPrimaryStage1,
          })

          checkBatchWriteIntegrity(batchReply, preMutations)
          batchesCompleted += 1
          sessionsProcessedCount += batchItems.length
          if (batchItems.length > 0) {
            markBatchConsumed(batchItems)
          }

          const trimmed = batchReply.trim()
          if (trimmed) {
            stageSummaries.push(trimmed)
            stage1NotesSections.push(
              stage1Batches.length > 1
                ? `## 第 ${idx + 1}/${stage1Batches.length} 批（${batchItems.length} 个会话）\n\n${trimmed}\n`
                : `## 增量阶段（${batchItems.length} 个会话）\n\n${trimmed}\n`,
            )
          }
        }
      }

      const stage1NotesPath =
        stage1NotesSections.length > 0
          ? this.writeStage1Notes(bot.id, dateKey, stage1NotesSections)
          : undefined

      // Stage 2: Deep Sleep in its own clean isolated session (remote-diff codebase verification,
      // capacity-aware consolidation & pruning, cold-memory curation, Layer 1 audit, SOP synthesis,
      // and weekly listener-rule effectiveness reflection).
      if (runDeepStage && Date.now() < deadlineMs) {
        const refreshedNowMs = Date.now()
        const memoryMarkdownPath = this.host.memory?.ensureMarkdownMirror(bot.id, refreshedNowMs)
        const allActive =
          this.host.memory?.listAllActive(bot.id) ?? []
        const ruleReport = ruleReflectionDue
          ? this.writeListenerRuleWeeklyReport(bot, refreshedNowMs)
          : undefined
        if (allActive.length > 0 || ruleReport) {
          let auditPath: string | undefined
          if (allActive.length > 0) {
            const groupDirs = this.host.store
              .listGroups(bot.id)
              .map((g) => resolveEffectiveWorkingDir(bot, g))
              .filter(Boolean)
            const repoSeedDirs = Array.from(new Set([...activeDirs, workingDir, ...groupDirs]))
            const auditRepos = discoverAuditGitRepos(repoSeedDirs, allActive)
            const defaultLookbackMs = refreshedNowMs - 7 * 24 * 60 * 60_000
            const sinceMs =
              prev.lastDreamAtMs !== undefined
                ? Math.max(defaultLookbackMs, Math.min(prev.lastDreamAtMs, refreshedNowMs - 24 * 60 * 60_000))
                : defaultLookbackMs
            const repoDiffs = await collectReposRemoteDiffs(auditRepos, sinceMs)
            auditPath = this.writeMemoryAudit(bot, allActive, refreshedNowMs, {
              repoDiffs,
              memorySoftLimit,
            })
          }
          const deepPrompt = composeDreamDeepConsolidationPrompt({
            botId: bot.id,
            botName: bot.name,
            workingDir,
            ...(prepared.activeWorkingDirs.length > 0
              ? { activeWorkingDirs: prepared.activeWorkingDirs }
              : {}),
            currentDateIso: dateKey,
            ...(memoryMarkdownPath ? { memoryMarkdownPath } : {}),
            ...(auditPath ? { memoryAuditPath: auditPath } : {}),
            ...(stage1NotesPath ? { stage1NotesPath } : {}),
            activeMemoryCount: allActive.length,
            memorySoftLimit,
            ...(ruleReport
              ? {
                  listenerRuleReportPath: ruleReport.path,
                  listenerRulesEvaluated: ruleReport.rulesEvaluated,
                  listenerRuleDiagnosesCount: ruleReport.diagnoses.length,
                }
              : {}),
            config: cfg,
          })
          const deepReply = await executeIsolatedStageTurn({
            stage: 'deep_consolidate',
            label: '阶段二 · 深度睡眠',
            sessionTitle: `Dreaming · 阶段二 深度睡眠 (${dateKey})`,
            runningSummary: '正在执行 Dreaming 阶段二（远端代码验真与记忆压缩反思）…',
            prompt: deepPrompt,
            isPrimary: !createdMainSession,
          })
          deepConsolidated = true
          const trimmed = deepReply.trim()
          if (trimmed) stageSummaries.push(trimmed)
          if (ruleReport) {
            ruleReflectionRan = true
            rulesEvaluated = ruleReport.rulesEvaluated
            ruleSuggestionsCount = ruleReport.diagnoses.length
            ruleReflectionSummary = extractRuleReflectionSummary(trimmed, ruleReport.diagnoses)
            this.appendRuleReflectionOutcome(ruleReport.path, dateKey, trimmed)
          }
        }
      }

      // Stage 3 & 4: Prospective Sleep in its own clean isolated session (open-loop audit,
      // updating/creating daytime reminders & optional isolated fixes).
      if (runProactiveStage && Date.now() < deadlineMs) {
        const snapshotPath = await this.writeOpenLoopsSnapshot({
          bot,
          dateKey,
          nowMs: Date.now(),
          activeDirs,
          preparedItems: prepared.selected,
        })
        const nextMorningIso = computeNextWorkdayMorning(
          now,
          bot.experimental.proactive.quietHoursEnd,
          bot.experimental.proactive.skipNonWorkdays,
        )
        const proactivePrompt = composeDreamProactivePrompt({
          botId: bot.id,
          botName: bot.name,
          workingDir,
          ...(prepared.activeWorkingDirs.length > 0
            ? { activeWorkingDirs: prepared.activeWorkingDirs }
            : {}),
          currentDateIso: dateKey,
          nextWorkdayMorningIso: nextMorningIso,
          openLoopsSnapshotPath: snapshotPath,
          ...(stage1NotesPath ? { stage1NotesPath } : {}),
          ...(lastDigestPath ? { transcriptDigestPath: lastDigestPath } : {}),
          config: cfg,
          proactive: bot.experimental.proactive,
        })
        const proactiveReply = await executeIsolatedStageTurn({
          stage: 'proactive_audit',
          label: '阶段三 · 前瞻盘点',
          sessionTitle: `Dreaming · 阶段三 前瞻盘点 (${dateKey})`,
          runningSummary: '正在执行 Dreaming 阶段三（未闭环盘点与提醒维护）…',
          prompt: proactivePrompt,
          isPrimary: !createdMainSession,
        })
        openLoopsAudited = true
        const trimmed = proactiveReply.trim()
        if (trimmed) stageSummaries.push(trimmed)
      }

      // Fallback: if Stage 2/3 were skipped (e.g. deadline cutoff or 0 active memories after Stage 1),
      // promote the last executed stage session as the primary auditable Dreaming session.
      if (!createdMainSession && stageSessions.length > 0) {
        const fallbackSid = brandString<SessionId>(stageSessions[stageSessions.length - 1]!.sessionId)
        await registerPrimarySession(fallbackSid, '已完成 Dreaming 整理')
        this.host.store.markSessionArchived?.(fallbackSid)
      }

      const finalWorktrees = await inspectAllActiveWorktrees(activeDirs)
      const worktreesCreated = finalWorktrees.filter(
        (w) => !initialWorktreePaths.has(w.worktreePath),
      ).length

      const finishedMs = Date.now()
      const durationMs = finishedMs - startedMs
      const memoryStats = mutationTracker?.snapshot()
      const totalMutations = mutationTracker?.totalMutations() ?? 0
      const createdReminders = reminderTracker?.createdItems() ?? []
      const updatedReminders = reminderTracker?.updatedItems() ?? []
      const remindersCreated = createdReminders.length
      const remindersUpdated = updatedReminders.length

      // Unconsumed sessions from either `maxSessionsPerRun` cap or wall-clock budget cutoff.
      const unconsumedSelectedCount = Math.max(0, prepared.selected.length - sessionsProcessedCount)
      const totalBacklogRemaining = prepared.backlogRemaining + unconsumedSelectedCount

      const proactiveStats: LarkDreamProactiveStats = {
        batchesRun: Math.max(1, batchesCompleted),
        backlogRemaining: totalBacklogRemaining,
        remindersCreated,
        ...(remindersUpdated > 0 ? { remindersUpdated } : {}),
        worktreesCreated,
        deepConsolidated,
        openLoopsAudited,
        ...(ruleReflectionRan
          ? {
              ruleReflectionRan: true,
              rulesEvaluated,
              ruleSuggestionsCount,
              ...(ruleReflectionSummary ? { ruleReflectionSummary } : {}),
            }
          : {}),
        ...(stageSessions.length > 0 ? { stageSessions } : {}),
      }

      const uniqueSummaries = Array.from(
        new Set(stageSummaries.map((s) => stripMarkdownForSummary(s)).filter(Boolean)),
      )
      const combinedReply = uniqueSummaries.join(' ')
      const cleanNote =
        combinedReply.length > MAX_DREAM_NOTE_CHARS
          ? `${combinedReply.slice(0, MAX_DREAM_NOTE_CHARS).trimEnd()}…`
          : combinedReply

      const hasAnyOutput =
        totalMutations > 0 ||
        remindersCreated > 0 ||
        remindersUpdated > 0 ||
        worktreesCreated > 0 ||
        ruleReflectionRan
      const outcome: 'memory_updated' | 'no_change' = hasAnyOutput ? 'memory_updated' : 'no_change'
      const memBadge = formatMemoryStatsBadge(memoryStats)
      const proactiveBadge = formatProactiveStatsBadge(proactiveStats)
      const badgeParts = [memBadge, proactiveBadge].filter(Boolean)
      const descriptor = badgeParts.length > 0 ? badgeParts.join(' · ') : memoryStats ? '无新增变更' : ''
      const batchNote = proactiveStats.batchesRun > 1 ? `（${proactiveStats.batchesRun} 批）` : ''
      const headerLabel = descriptor
        ? `已整理 ${sessionsProcessedCount} 个会话${batchNote}（${descriptor}）`
        : `已整理 ${sessionsProcessedCount} 个会话${batchNote}`
      const summaryNote = cleanNote ? `${headerLabel} · ${cleanNote}` : headerLabel

      this.appendDreamJournal({
        bot,
        dateKey,
        finishedMs,
        durationMs,
        sessionsProcessed: sessionsProcessedCount,
        memoryStats,
        proactiveStats,
        createdReminders: createdReminders.map((r) => ({
          id: r.id,
          title: r.title,
          scheduledAt: r.scheduledAt,
        })),
        updatedReminders: updatedReminders.map((r) => ({
          id: r.id,
          title: r.title,
          scheduledAt: r.scheduledAt,
        })),
        stageSummaries,
      })

      this.host.store.upsertDreamSession?.({
        sessionId: primarySessionId,
        botId: bot.id,
        botName: bot.name,
        workspaceName,
        workingDir,
        agentPreset: bot.agentPreset,
        ...(bot.runtimeProfileId ? { runtimeProfileId: bot.runtimeProfileId } : {}),
        ...(resolvedModelLabel ? { model: resolvedModelLabel } : {}),
        status: 'succeeded',
        outcome,
        ...(memoryStats ? { memoryStats } : {}),
        proactiveStats,
        dateKey,
        processedCount: sessionsProcessedCount,
        ...(cleanNote ? { summary: cleanNote } : {}),
        createdAtMs: startedMs,
        lastActivityMs: finishedMs,
        durationMs,
      })

      const updated = this.host.store.upsertDreamState({
        botId,
        status: 'succeeded',
        lastDreamAtMs: now.getTime(),
        lastCheckedDateKey: dateKey,
        ...(ruleReflectionRan
          ? {
              lastRuleReflectionDateKey: dateKey,
              lastRuleReflectionAtMs: now.getTime(),
            }
          : {
              ...(prev.lastRuleReflectionDateKey
                ? { lastRuleReflectionDateKey: prev.lastRuleReflectionDateKey }
                : {}),
              ...(prev.lastRuleReflectionAtMs !== undefined
                ? { lastRuleReflectionAtMs: prev.lastRuleReflectionAtMs }
                : {}),
            }),
        lastSessionId: primarySessionId,
        lastProcessedCount: sessionsProcessedCount,
        lastSummary: summaryNote,
        processedSessionIds: [...processedIdsSoFar],
        proactiveStats,
        backlogRemaining: totalBacklogRemaining,
      })

      this.host.store.recordUsageEvent?.({
        id: `dream:${primarySessionId}`,
        timestampMs: startedMs,
        recordKind: 'proactive',
        botId,
        chatId: 'dream:internal',
        chatType: 'internal',
        sessionId: primarySessionId,
        trigger: 'dreaming',
        agentPreset: bot.agentPreset,
        ...(resolvedModelLabel ? { model: resolvedModelLabel } : {}),
        outcome: 'completed',
        latencyMs: durationMs,
      })

      this.host.store.recordEvent({
        botId,
        sessionId: primarySessionId,
        durationMs,
        kind: 'lifecycle',
        summary: `Dreaming 完成：${headerLabel}`,
      })
      return updated
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const finishedMs = Date.now()
      const memoryStats = mutationTracker?.snapshot()
      const remindersCreated = reminderTracker?.createdCount() ?? 0
      const remindersUpdated = reminderTracker?.updatedCount() ?? 0
      const proactiveStats: LarkDreamProactiveStats = {
        batchesRun: batchesCompleted,
        backlogRemaining:
          prepared.backlogRemaining + Math.max(0, prepared.selected.length - sessionsProcessedCount),
        remindersCreated,
        ...(remindersUpdated > 0 ? { remindersUpdated } : {}),
        worktreesCreated: 0,
        deepConsolidated,
        openLoopsAudited,
        ...(stageSessions.length > 0 ? { stageSessions } : {}),
      }

      this.host.ctx.logger.error(`[workmate] dreaming failed for "${bot.name}": ${msg}`)
      if (createdMainSession) {
        await this.host.workspaces.archiveSession(primarySessionId).catch(() => {})
        this.host.store.markSessionArchived?.(primarySessionId)
        this.host.store.upsertDreamSession?.({
          sessionId: primarySessionId,
          botId: bot.id,
          botName: bot.name,
          workspaceName,
          workingDir,
          agentPreset: bot.agentPreset,
          ...(bot.runtimeProfileId ? { runtimeProfileId: bot.runtimeProfileId } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          status: 'failed',
          outcome: 'failed',
          ...(memoryStats ? { memoryStats } : {}),
          proactiveStats,
          dateKey,
          processedCount: sessionsProcessedCount,
          summary: msg,
          createdAtMs: startedMs,
          lastActivityMs: finishedMs,
          durationMs: finishedMs - startedMs,
        })
      }

      // Preserve any already-completed earlier batch watermarks; never advance the failing batch.
      const failedProcessedIds =
        batchesCompleted > 0 ? [...processedIdsSoFar] : prev.processedSessionIds
      const failed = this.host.store.upsertDreamState({
        ...prev,
        status: 'failed',
        lastCheckedDateKey: dateKey,
        ...(createdMainSession ? { lastSessionId: primarySessionId } : {}),
        lastSummary: `整理失败：${msg}`,
        processedSessionIds: failedProcessedIds,
        proactiveStats,
        backlogRemaining: proactiveStats.backlogRemaining,
      })
      this.host.store.recordUsageEvent?.({
        id: `dream:${createdMainSession ? primarySessionId : `${botId}:${startedMs}`}`,
        timestampMs: startedMs,
        recordKind: 'proactive',
        botId,
        chatId: 'dream:internal',
        chatType: 'internal',
        ...(createdMainSession ? { sessionId: primarySessionId } : {}),
        trigger: 'dreaming',
        agentPreset: bot.agentPreset,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        outcome: 'error',
        errorCode: 'dream_error',
        latencyMs: finishedMs - startedMs,
      })
      this.host.store.recordEvent({
        botId,
        ...(createdMainSession ? { sessionId: primarySessionId } : {}),
        kind: 'error',
        summary: `Dreaming 失败：${msg}`,
      })
      return failed
    } finally {
      mutationTracker?.dispose()
      reminderTracker?.dispose()
      this.runningBots.delete(botId)
      this.host.onActivityChange?.()
    }
  }

  private collectNewSessions(
    botId: string,
    processedSet: ReadonlySet<string>,
  ): LarkManagedSession[] {
    return this.host.store
      .listManagedSessionsForBot(botId)
      .filter(
        (ms) =>
          !processedSet.has(ms.sessionId) &&
          ms.trigger !== 'dreaming' &&
          ms.trigger !== 'reminder' &&
          ms.chatId !== 'dream:internal',
      )
      .sort((a, b) => {
        const tierDiff = triggerPriorityTier(a.trigger) - triggerPriorityTier(b.trigger)
        if (tierDiff !== 0) return tierDiff
        return a.lastActivityMs - b.lastActivityMs
      })
  }

  private async prepareTranscriptBatch(
    bot: LarkBotConfig,
    candidates: readonly LarkManagedSession[],
    maxSessionsPerRun: number,
    maxCharsPerSession: number,
  ): Promise<PreparedDreamBatch> {
    const persistence = this.host.ctx.get('sessionPersistence') as SessionPersistence | undefined
    const liveSessionsSvc = this.host.ctx.sessions as unknown as
      | { get?: (id: SessionId) => Session | undefined }
      | undefined

    const selected: PreparedDigestItem[] = []
    const consumedSessionIds: string[] = []
    const skippedNoiseSessionIds: string[] = []
    const activeWorkingDirSet = new Set<string>()
    const listenerFingerprintIndex = new Map<string, number>()

    const limit = maxSessionsPerRun > 0 ? maxSessionsPerRun : Number.POSITIVE_INFINITY
    let scannedIndex = 0

    for (; scannedIndex < candidates.length && selected.length < limit; scannedIndex += 1) {
      const ms = candidates[scannedIndex]!
      const { events, cwd } = await this.readSessionEvents(ms.sessionId, liveSessionsSvc, persistence)
      const digest = summarizeSessionEvents(events, maxCharsPerSession)

      if (!digest.markdown || (ms.trigger === 'listener' && !digest.hasSubstantiveAgentReply)) {
        skippedNoiseSessionIds.push(ms.sessionId)
        continue
      }

      const group = ms.chatId ? this.host.store.getGroup(bot.id, ms.chatId) : undefined
      const effectiveDir =
        (cwd ? expandWorkingDir(cwd) || cwd : '') ||
        resolveEffectiveWorkingDir(bot, group)
      if (effectiveDir) activeWorkingDirSet.add(effectiveDir)

      consumedSessionIds.push(ms.sessionId)

      if (ms.trigger === 'listener' && digest.fingerprint) {
        const dedupKey = `${ms.chatId}::${digest.fingerprint}`
        const existingIdx = listenerFingerprintIndex.get(dedupKey)
        if (existingIdx !== undefined) {
          const prevItem = selected[existingIdx]!
          selected[existingIdx] = {
            session: ms,
            digest,
            ...(effectiveDir ? { workingDir: effectiveDir } : {}),
            duplicateCount: prevItem.duplicateCount + 1,
            foldedSessionIds: [...prevItem.foldedSessionIds, ms.sessionId],
          }
          continue
        }
        listenerFingerprintIndex.set(dedupKey, selected.length)
      }

      selected.push({
        session: ms,
        digest,
        ...(effectiveDir ? { workingDir: effectiveDir } : {}),
        duplicateCount: 1,
        foldedSessionIds: [ms.sessionId],
      })
    }

    const backlogRemaining = Math.max(0, candidates.length - scannedIndex)

    return {
      selected,
      consumedSessionIds,
      skippedNoiseSessionIds,
      backlogRemaining,
      activeWorkingDirs: [...activeWorkingDirSet],
    }
  }

  private writeTranscriptDigest(
    botId: string,
    dateKey: string,
    items: readonly PreparedDigestItem[],
  ): string {
    const dreamDir = join(this.host.dataDir, 'dreaming', botId)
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
      const chatLabel = this.host.store.resolveChatName(ms.botId, ms.chatId) || ms.chatId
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

  private writeStage1Notes(botId: string, dateKey: string, sections: readonly string[]): string {
    const notesPath = join(this.host.dataDir, 'dreaming', botId, 'stage1-notes.md')
    const content = [
      `# Dreaming Stage 1 Notes (${dateKey})`,
      '',
      ...sections,
    ].join('\n')
    atomicWritePrivate(notesPath, content)
    return notesPath
  }

  private writeMemoryAudit(
    bot: LarkBotConfig,
    entries: ReturnType<MemoryService['list']>,
    nowMs: number,
    options: {
      readonly repoDiffs?: readonly RepoRemoteDiffSnapshot[]
      readonly memorySoftLimit?: number
    } = {},
  ): string {
    const auditPath = join(this.host.dataDir, 'dreaming', bot.id, 'memory-audit.md')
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

  private shouldRunWeeklyRuleReflection(
    bot: LarkBotConfig,
    prev: LarkDreamRunState,
    nowMs: number,
    explicitOverride?: boolean,
  ): boolean {
    if (explicitOverride === false) return false
    if (typeof this.host.store.queryWeeklyListenerComparison !== 'function') return false

    const hasConfiguredListener = this.host.store
      .listGroups(bot.id)
      .some((g) => g.enabled && g.listener.enabled)
    const weekly = this.host.store.queryWeeklyListenerComparison(bot.id, nowMs)
    const hasAnyRuleOrTraffic = hasConfiguredListener || weekly.current.rules.length > 0
    if (!hasAnyRuleOrTraffic) return false

    if (explicitOverride === true) return true
    if (prev.lastRuleReflectionAtMs === undefined) return true
    return nowMs - prev.lastRuleReflectionAtMs >= WEEKLY_RULE_REFLECTION_INTERVAL_MS
  }

  private writeListenerRuleWeeklyReport(
    bot: LarkBotConfig,
    nowMs: number,
  ): {
    readonly path: string
    readonly rulesEvaluated: number
    readonly diagnoses: readonly ListenerRuleWeeklyDiagnosis[]
  } | undefined {
    if (typeof this.host.store.queryWeeklyListenerComparison !== 'function') return undefined
    const weekly = this.host.store.queryWeeklyListenerComparison(bot.id, nowMs)
    if (weekly.current.rules.length === 0) return undefined

    const groupsByChatId = new Map(
      this.host.store.listGroups(bot.id).map((g) => [g.chatId, g]),
    )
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

    const reportPath = join(this.host.dataDir, 'dreaming', bot.id, 'listener-rules-weekly.md')
    atomicWritePrivate(reportPath, rendered.markdown)
    return {
      path: reportPath,
      rulesEvaluated: rules.length,
      diagnoses: rendered.diagnoses,
    }
  }

  private appendRuleReflectionOutcome(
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

  private async writeOpenLoopsSnapshot(input: {
    readonly bot: LarkBotConfig
    readonly dateKey: string
    readonly nowMs: number
    readonly activeDirs: readonly string[]
    readonly preparedItems: readonly PreparedDigestItem[]
  }): Promise<string> {
    const { bot, dateKey, nowMs, activeDirs, preparedItems } = input
    const snapshotPath = join(this.host.dataDir, 'dreaming', bot.id, 'open-loops-snapshot.md')
    const cutoffMs = nowMs - RECENT_LOOP_WINDOW_MS

    const allReminders = this.host.store.listReminders?.('all') ?? []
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
    const recentErrorEvents = (this.host.store.listEvents?.() ?? [])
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
        const chatLabel = this.host.store.resolveChatName(ms.botId, ms.chatId) || ms.chatId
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

  private appendDreamJournal(input: {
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
  }): void {
    try {
      const journalPath = join(this.host.dataDir, 'dreaming', input.bot.id, 'DREAMS.md')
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

  private async readSessionEvents(
    sessionId: string,
    liveSessionsSvc: { get?: (id: SessionId) => Session | undefined } | undefined,
    persistence: SessionPersistence | undefined,
  ): Promise<{ readonly events: readonly SessionEvent[]; readonly cwd?: string }> {
    const sid = brandString<SessionId>(sessionId)
    const live = liveSessionsSvc?.get?.(sid)
    if (live && typeof live.snapshotEvents === 'function') {
      const snap = live.snapshotEvents()
      const liveCwd = (live as { header?: { cwd?: string } }).header?.cwd
      if (snap.length > 0) {
        return {
          events: snap.slice(-MAX_EVENTS_PER_SESSION),
          ...(liveCwd ? { cwd: liveCwd } : {}),
        }
      }
    }
    if (!persistence) return { events: [] }
    try {
      const handle = await persistence.open(sid, 'read')
      try {
        const allEvents: SessionEvent[] = []
        let offset = 0
        while (allEvents.length < MAX_EVENTS_PER_SESSION) {
          const remaining = MAX_EVENTS_PER_SESSION - allEvents.length
          const pageSize = Math.min(READ_EVENTS_PAGE_SIZE, remaining)
          const res = await handle.read(offset, pageSize)
          if (!res.events || res.events.length === 0) break
          allEvents.push(...res.events)
          offset += res.events.length
          if (res.events.length < pageSize) break
        }
        const persistedCwd = handle.header?.cwd
        return {
          events: allEvents,
          ...(persistedCwd ? { cwd: persistedCwd } : {}),
        }
      } finally {
        await handle.close().catch(() => {})
      }
    } catch {
      return { events: [] }
    }
  }
}
