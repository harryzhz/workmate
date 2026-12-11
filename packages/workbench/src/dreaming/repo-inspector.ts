import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import {
  expandWorkingDir,
  type LarkMemoryEntry,
  type RepoRemoteCommitSummary,
  type RepoRemoteDiffSnapshot,
} from '@workmate/channel-lark'

const execFileAsync = promisify(execFile)

const GIT_INSPECT_TIMEOUT_MS = 3_000
const GIT_FETCH_TIMEOUT_MS = 8_000
const MAX_AUDIT_REPOS = 12
const MAX_REMOTE_COMMITS_PER_REPO = 25
const MAX_CHANGED_FILES_PER_REPO = 120
export const REPO_DIFF_CACHE_TTL_MS = 30 * 60_000
export const MAX_REPO_DIFF_CACHE_ENTRIES = 64

interface RepoDiffCacheEntry {
  readonly fetchedAtMs: number
  readonly fetchStatus: 'ok' | 'offline_fallback'
  readonly snapshotSinceMs: number
  readonly snapshot: RepoRemoteDiffSnapshot
}

const repoDiffCache = new Map<string, RepoDiffCacheEntry>()

export function clearRepoDiffCache(): void {
  repoDiffCache.clear()
}

export function getRepoDiffCacheSize(): number {
  return repoDiffCache.size
}

function normalizeCacheRepoDir(repoDir: string): string {
  return (expandWorkingDir(repoDir) || repoDir.trim()).replace(/\/+$/, '')
}

function getFreshCachedRepoEntry(
  cacheKey: string,
  nowMs: number,
): RepoDiffCacheEntry | undefined {
  const entry = repoDiffCache.get(cacheKey)
  if (!entry) return undefined
  if (nowMs - entry.fetchedAtMs >= REPO_DIFF_CACHE_TTL_MS) {
    repoDiffCache.delete(cacheKey)
    return undefined
  }
  // Refresh LRU recency.
  repoDiffCache.delete(cacheKey)
  repoDiffCache.set(cacheKey, entry)
  return entry
}

function setCachedRepoEntry(cacheKey: string, entry: RepoDiffCacheEntry): void {
  repoDiffCache.delete(cacheKey)
  repoDiffCache.set(cacheKey, entry)
  while (repoDiffCache.size > MAX_REPO_DIFF_CACHE_ENTRIES) {
    const oldestKey = repoDiffCache.keys().next().value as string | undefined
    if (oldestKey === undefined) break
    repoDiffCache.delete(oldestKey)
  }
}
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

export interface WorktreeInspectItem {
  readonly repoDir: string
  readonly worktreePath: string
  readonly branch: string
  readonly dirtyFiles: number
}

function isGitRepoDir(dir: string): boolean {
  if (!dir) return false
  try {
    return existsSync(join(dir, '.git'))
  } catch {
    return false
  }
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
      if (
        !wtPath ||
        (!wtPath.includes(`${join('.worktrees', '')}`) &&
          !wtPath.includes('/.worktrees/') &&
          !wtPath.includes('\\.worktrees\\'))
      ) {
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

export async function inspectAllActiveWorktrees(
  dirs: readonly string[],
): Promise<WorktreeInspectItem[]> {
  const uniqueDirs = Array.from(
    new Set(dirs.map((d) => expandWorkingDir(d) || d.trim()).filter(Boolean)),
  )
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

async function collectRepoRecentCommits(
  repoDir: string,
  remoteRef: string,
  sinceIso: string,
): Promise<RepoRemoteCommitSummary[]> {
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
  return commits
}

async function collectRepoChangedFiles(
  repoDir: string,
  remoteRef: string,
  sinceIso: string,
  behindCount: number,
): Promise<string[]> {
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

  return [...changedFileSet]
}

/**
 * Performs a strictly read-only remote sync (`git fetch --quiet origin`) and extracts
 * recent remote commits, changed files, and local-HEAD lag without mutating the working tree.
 * Results (and remote fetch status) are cached per normalized repository directory for
 * 30 minutes (`REPO_DIFF_CACHE_TTL_MS`) in a bounded LRU map (max 64 repos).
 */
export async function inspectRepoRemoteDiff(
  repoDir: string,
  sinceMs: number,
  options?: { readonly nowMs?: number; readonly bypassCache?: boolean },
): Promise<RepoRemoteDiffSnapshot | undefined> {
  const normalizedDir = normalizeCacheRepoDir(repoDir)
  if (!normalizedDir || !existsSync(normalizedDir)) return undefined

  const nowMs = options?.nowMs ?? Date.now()
  const cached = options?.bypassCache ? undefined : getFreshCachedRepoEntry(normalizedDir, nowMs)
  if (cached && cached.snapshotSinceMs <= sinceMs) {
    return cached.snapshot
  }

  let localHead = ''
  try {
    const res = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: normalizedDir,
      timeout: GIT_INSPECT_TIMEOUT_MS,
    })
    localHead = res.stdout.trim()
    if (!localHead) return undefined
  } catch {
    return undefined
  }

  let fetchStatus: 'ok' | 'offline_fallback'
  let fetchedAtMs: number
  if (cached) {
    // Reuse fresh remote fetch within TTL when widening the local commit lookback window.
    fetchStatus = cached.fetchStatus
    fetchedAtMs = cached.fetchedAtMs
  } else {
    fetchStatus = 'offline_fallback'
    fetchedAtMs = nowMs
    try {
      await execFileAsync('git', ['fetch', '--quiet', 'origin'], {
        cwd: normalizedDir,
        timeout: GIT_FETCH_TIMEOUT_MS,
        maxBuffer: 128 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
      fetchStatus = 'ok'
    } catch {
      // Offline, auth-less, or local-only repo: degrade cleanly without failing Dreaming.
    }
  }

  const remoteRef = await resolveRemoteDefaultRef(normalizedDir)
  let remoteHead = localHead
  try {
    const res = await execFileAsync('git', ['rev-parse', '--short', remoteRef], {
      cwd: normalizedDir,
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
        cwd: normalizedDir,
        timeout: GIT_INSPECT_TIMEOUT_MS,
      })
      behindCount = Math.max(0, Number.parseInt(res.stdout.trim(), 10) || 0)
    } catch {
      behindCount = 0
    }
  }

  const sinceIso = new Date(sinceMs).toISOString()
  const [commits, changedFiles] = await Promise.all([
    collectRepoRecentCommits(normalizedDir, remoteRef, sinceIso),
    collectRepoChangedFiles(normalizedDir, remoteRef, sinceIso, behindCount),
  ])

  const snapshot: RepoRemoteDiffSnapshot = {
    repoDir: normalizedDir,
    repoName: basename(normalizedDir) || normalizedDir,
    remoteRef,
    localHead,
    remoteHead,
    behindCount,
    fetchStatus,
    commits,
    changedFiles,
  }
  setCachedRepoEntry(normalizedDir, {
    fetchedAtMs,
    fetchStatus,
    snapshotSinceMs: sinceMs,
    snapshot,
  })
  return snapshot
}

export async function collectReposRemoteDiffs(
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
