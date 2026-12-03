import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ExternalUsageLedgerEntry, ExternalUsageLedgerSnapshot } from '../types.js'
import {
  effectiveTokenTotal,
  mergeTokenUsage,
  normalizeDisjointTokenUsage,
  subtractDisjointTokenUsage,
  ZERO_TOKEN_USAGE,
} from './usage-math.js'

const SAFE_CODEX_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DEFAULT_MAX_SCAN_DAYS = 14
const MAX_PATH_CACHE_ENTRIES = 1_000
const DIR_SCAN_CACHE_TTL_MS = 30_000

const rolloutPathCache = new Map<string, string>()
const scannedDirCache = new Map<string, { readonly scannedAtMs: number; readonly files: readonly string[] }>()

function cacheRolloutPath(key: string, filePath: string): void {
  rolloutPathCache.delete(key)
  rolloutPathCache.set(key, filePath)
  while (rolloutPathCache.size > MAX_PATH_CACHE_ENTRIES) {
    const oldest = rolloutPathCache.keys().next().value
    if (oldest === undefined) break
    rolloutPathCache.delete(oldest)
  }
}

function readDayDirFilesCached(dir: string): readonly string[] {
  const now = Date.now()
  const cached = scannedDirCache.get(dir)
  if (cached && now - cached.scannedAtMs < DIR_SCAN_CACHE_TTL_MS) {
    return cached.files
  }
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    files = []
  }
  scannedDirCache.delete(dir)
  scannedDirCache.set(dir, { scannedAtMs: now, files })
  while (scannedDirCache.size > 128) {
    const oldest = scannedDirCache.keys().next().value
    if (oldest === undefined) break
    scannedDirCache.delete(oldest)
  }
  return files
}

export function resolveCodexSessionsDir(
  options: { readonly codexHome?: string; readonly env?: NodeJS.ProcessEnv } = {},
): string {
  const env = options.env ?? process.env
  const home =
    options.codexHome?.trim() ||
    env.CODEX_HOME?.trim() ||
    join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), '.codex')
  return join(home, 'sessions')
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function listCandidateDayDirs(
  sessionsDir: string,
  options: { readonly sinceMs?: number; readonly untilMs?: number },
): string[] {
  const endMs = (options.untilMs ?? Date.now()) + 24 * 3_600_000
  const startMs =
    options.sinceMs !== undefined
      ? options.sinceMs - 24 * 3_600_000
      : Date.now() - DEFAULT_MAX_SCAN_DAYS * 24 * 3_600_000
  const dirs: string[] = []
  const seen = new Set<string>()
  const dayMs = 24 * 3_600_000
  const maxDays = 60

  let cursor = endMs
  let count = 0
  while (cursor >= startMs && count < maxDays) {
    const d = new Date(cursor)
    const rel = join(String(d.getFullYear()), pad2(d.getMonth() + 1), pad2(d.getDate()))
    if (!seen.has(rel)) {
      seen.add(rel)
      const full = join(sessionsDir, rel)
      if (existsSync(full)) dirs.push(full)
    }
    cursor -= dayMs
    count += 1
  }
  return dirs
}

export function locateCodexRolloutFile(
  threadId: string,
  options: {
    readonly codexHome?: string
    readonly env?: NodeJS.ProcessEnv
    readonly sinceMs?: number
    readonly untilMs?: number
  } = {},
): string | undefined {
  const cleanId = threadId.trim()
  if (!SAFE_CODEX_THREAD_ID_RE.test(cleanId) || cleanId.includes('..')) return undefined

  const sessionsDir = resolveCodexSessionsDir(options)
  if (!existsSync(sessionsDir)) return undefined

  const cacheKey = `${sessionsDir}::${cleanId}`
  const cached = rolloutPathCache.get(cacheKey)
  if (cached && existsSync(cached)) return cached

  const suffix = `${cleanId}.jsonl`
  const dayDirs = listCandidateDayDirs(sessionsDir, options)
  for (const dir of dayDirs) {
    const entries = readDayDirFilesCached(dir)
    for (const file of entries) {
      if (file.endsWith(suffix)) {
        const fullPath = join(dir, file)
        cacheRolloutPath(cacheKey, fullPath)
        return fullPath
      }
    }
  }
  return undefined
}

function asNonNegativeInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0
}

function parseRawCodexUsageBucket(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const inputTokens = asNonNegativeInt(rec.input_tokens)
  const outputTokens = asNonNegativeInt(rec.output_tokens)
  const cacheReadTokens = asNonNegativeInt(rec.cached_input_tokens)
  const cacheWriteTokens = asNonNegativeInt(rec.cache_write_input_tokens)
  const reasoningTokens = asNonNegativeInt(rec.reasoning_output_tokens)
  const totalTokens = asNonNegativeInt(rec.total_tokens)
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return undefined
  return normalizeDisjointTokenUsage({
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(totalTokens > 0 ? { totalTokens } : {}),
  })
}

export interface CodexUsageLedgerReadOptions {
  readonly codexHome?: string
  readonly env?: NodeJS.ProcessEnv
  readonly sinceMs?: number
  readonly untilMs?: number
}

/**
 * Reads authoritative per-step token deltas from a Codex rollout JSONL file
 * (`event_msg.token_count.info.total_token_usage`), normalized into DSH disjoint
 * `TokenUsage` semantics.
 */
export function readCodexUsageLedger(
  threadId: string,
  options: CodexUsageLedgerReadOptions = {},
): ExternalUsageLedgerSnapshot | undefined {
  const cleanId = threadId.trim()
  if (!SAFE_CODEX_THREAD_ID_RE.test(cleanId) || cleanId.includes('..')) return undefined

  const filePath = locateCodexRolloutFile(cleanId, options)
  if (!filePath) return undefined

  let content: string
  let fallbackMs = Date.now()
  try {
    fallbackMs = Math.round(statSync(filePath).mtimeMs)
    content = readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }

  let currentModel = ''
  let prevCumulative: TokenUsage | undefined
  const entries: ExternalUsageLedgerEntry[] = []

  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const type = obj.type
    const payload = obj.payload as Record<string, unknown> | undefined
    if (!payload || typeof payload !== 'object') continue

    if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim()) {
        currentModel = payload.model.trim()
      }
      continue
    }

    if (type !== 'event_msg' || payload.type !== 'token_count') continue
    const info = payload.info as Record<string, unknown> | undefined
    if (!info || typeof info !== 'object') continue

    const currCumulative = parseRawCodexUsageBucket(info.total_token_usage)
    const lastStep = parseRawCodexUsageBucket(info.last_token_usage)

    let delta: TokenUsage | undefined
    if (currCumulative) {
      if (!prevCumulative) {
        delta = currCumulative
      } else if (effectiveTokenTotal(currCumulative) > effectiveTokenTotal(prevCumulative)) {
        delta = subtractDisjointTokenUsage(currCumulative, prevCumulative)
      } else if (effectiveTokenTotal(currCumulative) < effectiveTokenTotal(prevCumulative)) {
        delta = lastStep ?? currCumulative
      }
      prevCumulative = currCumulative
    } else if (lastStep) {
      delta = lastStep
    }

    if (!delta || effectiveTokenTotal(delta) === 0) continue

    const parsedTs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : Number.NaN
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : fallbackMs
    if (options.sinceMs !== undefined && timestampMs < options.sinceMs) continue
    if (options.untilMs !== undefined && timestampMs >= options.untilMs) continue

    entries.push({
      timestampMs,
      usage: delta,
      ...(currentModel ? { model: currentModel } : {}),
    })
  }

  let totalUsage: TokenUsage = ZERO_TOKEN_USAGE
  for (const entry of entries) {
    totalUsage = mergeTokenUsage(totalUsage, entry.usage)
  }

  return {
    externalId: cleanId,
    totalUsage,
    entries,
  }
}
