import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { BridgeDatabase } from './database.js'

export const DEFAULT_INTERNAL_SESSION_DISK_TTL_MS = 30 * 24 * 60 * 60_000
export const DEFAULT_HUMAN_SESSION_DISK_TTL_MS = 90 * 24 * 60 * 60_000
export const DEFAULT_MAX_SESSION_DIRS_PER_RUN = 200
export const SESSION_DIR_NAME_RE = /^session-[a-zA-Z0-9_-]+$/

const ALWAYS_INTERNAL_TRIGGERS = new Set(['dreaming', 'triage', 'peer-ask'])
const CONDITIONAL_INTERNAL_TRIGGERS = new Set(['listener', 'reminder'])

export interface PruneExpiredSessionDirsOptions {
  readonly sessionsRoot: string
  readonly db: BridgeDatabase
  readonly activeSessionIds?: ReadonlySet<string>
  readonly nowMs?: number
  readonly internalTtlMs?: number
  readonly humanTtlMs?: number
  readonly maxDeletePerRun?: number
}

export interface PruneExpiredSessionDirsResult {
  readonly scannedDirs: number
  readonly deletedInternalDirs: number
  readonly deletedHumanDirs: number
  readonly skippedActive: number
  readonly skippedUnknown: number
  readonly skippedNotExpired: number
  readonly hitLimit: boolean
  readonly deletedSessionIds: readonly string[]
}

/**
 * Resolves the host DSH `<dshHome>/sessions` directory adjacent to WorkMate's `dataDir`
 * (`<dshHome>/workmate` or legacy `<dshHome>/lark-bridge`).
 */
export function resolveDshSessionsRoot(dataDir: string): string {
  const base = basename(dataDir)
  if (base === 'workmate' || base === 'lark-bridge') {
    return join(dirname(dataDir), 'sessions')
  }
  return join(dirname(dataDir), 'sessions')
}

interface SessionOwnershipIndex {
  readonly activeIds: ReadonlySet<string>
  readonly knownIds: ReadonlySet<string>
  readonly internalIds: ReadonlySet<string>
}

function queryTableExists(db: BridgeDatabase, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { found?: number } | undefined
  return Boolean(row?.found)
}

function buildSessionOwnershipIndex(
  db: BridgeDatabase,
  extraActiveIds?: ReadonlySet<string>,
): SessionOwnershipIndex {
  const activeIds = new Set<string>(extraActiveIds ?? [])
  const knownIds = new Set<string>()
  const internalIds = new Set<string>()
  const repliedIds = new Set<string>()
  const telemetryTriggers = new Map<string, Set<string>>()

  if (queryTableExists(db, 'session_bindings')) {
    const rows = db.prepare('SELECT session_id FROM session_bindings').all() as Array<{
      session_id?: string
    }>
    for (const r of rows) {
      if (r.session_id) {
        activeIds.add(r.session_id)
        knownIds.add(r.session_id)
      }
    }
  }

  if (queryTableExists(db, 'pending_turns')) {
    const rows = db
      .prepare("SELECT session_id FROM pending_turns WHERE session_id IS NOT NULL AND session_id != ''")
      .all() as Array<{ session_id?: string }>
    for (const r of rows) {
      if (r.session_id) {
        activeIds.add(r.session_id)
        knownIds.add(r.session_id)
      }
    }
  }

  if (queryTableExists(db, 'telemetry_usage_events')) {
    const rows = db
      .prepare(
        `SELECT session_id, trigger, outcome
         FROM telemetry_usage_events
         WHERE session_id != ''`,
      )
      .all() as Array<{ session_id?: string; trigger?: string; outcome?: string }>
    for (const r of rows) {
      const sid = r.session_id?.trim()
      if (!sid) continue
      knownIds.add(sid)
      if (r.outcome === 'replied' || r.outcome === 'quick_reply') {
        repliedIds.add(sid)
      }
      if (r.trigger) {
        let triggers = telemetryTriggers.get(sid)
        if (!triggers) {
          triggers = new Set<string>()
          telemetryTriggers.set(sid, triggers)
        }
        triggers.add(r.trigger)
      }
    }
  }

  if (queryTableExists(db, 'dream_sessions')) {
    const rows = db.prepare('SELECT session_id FROM dream_sessions').all() as Array<{
      session_id?: string
    }>
    for (const r of rows) {
      if (r.session_id) {
        knownIds.add(r.session_id)
        internalIds.add(r.session_id)
      }
    }
  }

  if (queryTableExists(db, 'triage_sessions')) {
    const rows = db.prepare('SELECT session_id FROM triage_sessions').all() as Array<{
      session_id?: string
    }>
    for (const r of rows) {
      if (r.session_id) {
        knownIds.add(r.session_id)
        internalIds.add(r.session_id)
      }
    }
  }

  if (queryTableExists(db, 'dream_session_watermarks')) {
    const rows = db.prepare('SELECT session_id FROM dream_session_watermarks').all() as Array<{
      session_id?: string
    }>
    for (const r of rows) {
      if (r.session_id) knownIds.add(r.session_id)
    }
  }

  if (queryTableExists(db, 'external_session_links')) {
    const rows = db.prepare('SELECT session_id FROM external_session_links').all() as Array<{
      session_id?: string
    }>
    for (const r of rows) {
      if (r.session_id) knownIds.add(r.session_id)
    }
  }

  const managedSeen = new Set<string>()
  if (queryTableExists(db, 'managed_sessions')) {
    const rows = db
      .prepare('SELECT session_id, trigger, archived_at_ms FROM managed_sessions')
      .all() as Array<{
      session_id?: string
      trigger?: string | null
      archived_at_ms?: number | null
    }>
    for (const r of rows) {
      const sid = r.session_id?.trim()
      if (!sid) continue
      managedSeen.add(sid)
      knownIds.add(sid)
      if (r.archived_at_ms === null || r.archived_at_ms === undefined) {
        activeIds.add(sid)
        continue
      }
      const trig = r.trigger?.trim() ?? ''
      if (ALWAYS_INTERNAL_TRIGGERS.has(trig)) {
        internalIds.add(sid)
      } else if (CONDITIONAL_INTERNAL_TRIGGERS.has(trig) && !repliedIds.has(sid)) {
        internalIds.add(sid)
      }
    }
  }

  // For archived sessions already pruned from `managed_sessions` but present in telemetry,
  // classify as internal only if all observed triggers are internal/no-reply noise.
  for (const [sid, triggers] of telemetryTriggers) {
    if (managedSeen.has(sid) || internalIds.has(sid) || triggers.size === 0) continue
    let allInternal = true
    for (const trig of triggers) {
      if (ALWAYS_INTERNAL_TRIGGERS.has(trig)) continue
      if (CONDITIONAL_INTERNAL_TRIGGERS.has(trig) && !repliedIds.has(sid)) continue
      allInternal = false
      break
    }
    if (allInternal) {
      internalIds.add(sid)
    }
  }

  return { activeIds, knownIds, internalIds }
}

/**
 * Computes the latest `mtimeMs` of a session directory and all regular entries inside it
 * without following symlinks. Returns `undefined` if unreadable or if any symlink is found
 * (fail-closed: never delete symlinked directories).
 */
function computeDirLatestMtimeMs(dirPath: string): number | undefined {
  let rootStat
  try {
    rootStat = lstatSync(dirPath)
  } catch {
    return undefined
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined
  let latestMs = rootStat.mtimeMs

  const stack: string[] = [dirPath]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      return undefined
    }
    for (const entry of entries) {
      const childPath = join(cur, entry.name)
      let st
      try {
        st = lstatSync(childPath)
      } catch {
        return undefined
      }
      if (st.isSymbolicLink()) return undefined
      if (st.mtimeMs > latestMs) latestMs = st.mtimeMs
      if (st.isDirectory()) {
        stack.push(childPath)
      }
    }
  }
  return latestMs
}

/**
 * Tiered disk-space garbage collector for `<dshHome>/sessions/<workspaceSlug>/<sessionId>`
 * enforcing all 5 safety invariants:
 * 1. Strict two-level `<workspaceSlug>/<sessionId>` scan matching `/^session-[a-zA-Z0-9_-]+$/`.
 * 2. Active protection: skips `session_bindings`, `pending_turns`, unarchived `managed_sessions`,
 *    and caller-supplied `activeSessionIds`.
 * 3. WorkMate ownership proof: only touches sessions confirmed present in WorkMate's SQLite tables;
 *    unknown native desktop sessions are NEVER deleted.
 * 4. Tiered TTL: 30d for internal/noise sessions (`dreaming`/`triage`/`peer-ask`/silent `listener`
 *    or `reminder`), 90d for archived human-interactive sessions.
 * 5. Directory + inner files' latest `mtimeMs < nowMs - ttlMs`, capped at `maxDeletePerRun` (200).
 */
export function pruneExpiredSessionDirs(
  options: PruneExpiredSessionDirsOptions,
): PruneExpiredSessionDirsResult {
  const nowMs = options.nowMs ?? Date.now()
  const internalTtlMs = Math.max(60_000, options.internalTtlMs ?? DEFAULT_INTERNAL_SESSION_DISK_TTL_MS)
  const humanTtlMs = Math.max(internalTtlMs, options.humanTtlMs ?? DEFAULT_HUMAN_SESSION_DISK_TTL_MS)
  const maxDeletePerRun = Math.max(1, Math.floor(options.maxDeletePerRun ?? DEFAULT_MAX_SESSION_DIRS_PER_RUN))

  if (!options.sessionsRoot || !existsSync(options.sessionsRoot)) {
    return {
      scannedDirs: 0,
      deletedInternalDirs: 0,
      deletedHumanDirs: 0,
      skippedActive: 0,
      skippedUnknown: 0,
      skippedNotExpired: 0,
      hitLimit: false,
      deletedSessionIds: [],
    }
  }

  let rootStat
  try {
    rootStat = lstatSync(options.sessionsRoot)
  } catch {
    return {
      scannedDirs: 0,
      deletedInternalDirs: 0,
      deletedHumanDirs: 0,
      skippedActive: 0,
      skippedUnknown: 0,
      skippedNotExpired: 0,
      hitLimit: false,
      deletedSessionIds: [],
    }
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return {
      scannedDirs: 0,
      deletedInternalDirs: 0,
      deletedHumanDirs: 0,
      skippedActive: 0,
      skippedUnknown: 0,
      skippedNotExpired: 0,
      hitLimit: false,
      deletedSessionIds: [],
    }
  }

  const index = buildSessionOwnershipIndex(options.db, options.activeSessionIds)
  let scannedDirs = 0
  let deletedInternalDirs = 0
  let deletedHumanDirs = 0
  let skippedActive = 0
  let skippedUnknown = 0
  let skippedNotExpired = 0
  let hitLimit = false
  const deletedSessionIds: string[] = []

  let workspaceDirents
  try {
    workspaceDirents = readdirSync(options.sessionsRoot, { withFileTypes: true })
  } catch {
    return {
      scannedDirs: 0,
      deletedInternalDirs: 0,
      deletedHumanDirs: 0,
      skippedActive: 0,
      skippedUnknown: 0,
      skippedNotExpired: 0,
      hitLimit: false,
      deletedSessionIds: [],
    }
  }

  outer: for (const wsDirent of workspaceDirents) {
    if (wsDirent.isSymbolicLink() || !wsDirent.isDirectory()) continue
    const wsPath = join(options.sessionsRoot, wsDirent.name)
    let sessionDirents
    try {
      sessionDirents = readdirSync(wsPath, { withFileTypes: true })
    } catch {
      continue
    }

    for (const sessDirent of sessionDirents) {
      if (sessDirent.isSymbolicLink() || !sessDirent.isDirectory()) continue
      const sessionId = sessDirent.name
      if (!SESSION_DIR_NAME_RE.test(sessionId)) continue
      scannedDirs += 1

      if (index.activeIds.has(sessionId)) {
        skippedActive += 1
        continue
      }
      if (!index.knownIds.has(sessionId)) {
        skippedUnknown += 1
        continue
      }

      const isInternal = index.internalIds.has(sessionId)
      const ttlMs = isInternal ? internalTtlMs : humanTtlMs
      const sessionDirPath = join(wsPath, sessionId)
      const latestMtimeMs = computeDirLatestMtimeMs(sessionDirPath)
      if (latestMtimeMs === undefined || latestMtimeMs >= nowMs - ttlMs) {
        skippedNotExpired += 1
        continue
      }

      if (deletedSessionIds.length >= maxDeletePerRun) {
        hitLimit = true
        break outer
      }

      try {
        rmSync(sessionDirPath, { recursive: true, force: true })
        deletedSessionIds.push(sessionId)
        if (isInternal) deletedInternalDirs += 1
        else deletedHumanDirs += 1
      } catch {
        // Best-effort removal; skip unreadable or concurrently removed dir.
      }
    }
  }

  return {
    scannedDirs,
    deletedInternalDirs,
    deletedHumanDirs,
    skippedActive,
    skippedUnknown,
    skippedNotExpired,
    hitLimit,
    deletedSessionIds,
  }
}
