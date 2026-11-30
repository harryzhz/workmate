import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DB_FILENAME,
  LEGACY_BRIDGE_STATE_FILENAME,
  LEGACY_STATE_FILENAME,
  tightenFileMode,
} from './database.js'
import { inspectInstanceLockFile } from './db-cli.js'
import { migrateLegacyJsonToSqlite, parseLegacyStatePayload } from './legacy-migrator.js'

export interface DshMigrationCounts {
  readonly bots: number
  readonly groups: number
  readonly memories: number
  readonly reminders: number
  readonly bindings: number
}

export interface DshMigrationOptions {
  /** Source DSH home (`~/.dsh`) or direct `lark-bridge` data dir containing `bridge.db`. */
  readonly from?: string
  /** Target WorkMate home (`~/.workmate`). */
  readonly to?: string
  /** Compute plan & source counts without writing any files. */
  readonly dryRun?: boolean
  /** Overwrite existing target `bridge.db` (creates a timestamped backup first). */
  readonly force?: boolean
  /** Also migrate `~/.dsh/sessions` and `~/.dsh/attachments` when source is a DSH home. Defaults to true. */
  readonly includeSessions?: boolean
  /** Mark migrated bots as disabled in target DB (safe for preview/staging without Feishu WebSocket split-brain). */
  readonly disableBots?: boolean
  /** Rewrite legacy `lark-bridge` CLI commands in migrated `storages/schedule.json` to `workmate`. Defaults to true. */
  readonly rewriteLegacyCliCommands?: boolean
}

export interface DshMigrationReport {
  readonly ok: true
  readonly dryRun: boolean
  readonly sourceHome?: string
  readonly sourceDataDir: string
  readonly targetHome: string
  readonly targetDataDir: string
  readonly counts: DshMigrationCounts
  readonly copiedItems: readonly string[]
  readonly skippedItems: readonly string[]
  readonly rewrittenSchedules?: readonly string[]
  readonly backupPath?: string
}

const SENSITIVE_FILENAMES = new Set([
  DB_FILENAME,
  'open-platform-session.json',
  'user-oauth-tokens.json',
  'config.snapshot.json',
])

const LEGACY_SOURCE_DB_FILENAMES = [DB_FILENAME, 'lark-bridge.db', 'bridge.db'] as const
const LEGACY_SOURCE_JSON_FILENAMES = [LEGACY_STATE_FILENAME, LEGACY_BRIDGE_STATE_FILENAME] as const

const SKIP_EPHEMERAL_ENTRIES = new Set([
  DB_FILENAME,
  `${DB_FILENAME}-wal`,
  `${DB_FILENAME}-shm`,
  'lark-bridge.db',
  'lark-bridge.db-wal',
  'lark-bridge.db-shm',
  'bridge.db',
  'bridge.db-wal',
  'bridge.db-shm',
  'state.db',
  'state.db-wal',
  'state.db-shm',
  'bridge.lock',
  'workmate.lock',
  'cli-endpoint.json',
  'operator-token',
  'plugin-update-status.json',
  'workmate-cutover.lock',
  'workmate-cutover.log',
  'workmate-cutover-runner.mjs',
  'bin',
  'backups',
  'logs',
])

function findDbInDir(dir: string): string | undefined {
  for (const name of LEGACY_SOURCE_DB_FILENAMES) {
    const p = join(dir, name)
    if (existsSync(p)) return p
  }
  return undefined
}

function findLegacyJsonInDir(dir: string): string | undefined {
  for (const name of LEGACY_SOURCE_JSON_FILENAMES) {
    const p = join(dir, name)
    if (existsSync(p)) return p
  }
  return undefined
}

function expandHome(raw: string): string {
  return resolve(raw.trim().replace(/^~(?=\/|$)/, homedir()))
}

function resolveSourcePaths(rawFrom?: string): {
  readonly sourceHome?: string
  readonly sourceDataDir: string
  readonly srcDbPath?: string
  readonly srcJsonPath?: string
} {
  const candidate = rawFrom?.trim()
    ? expandHome(rawFrom)
    : join(homedir(), '.dsh')

  const directDb = findDbInDir(candidate)
  if (directDb) {
    return { sourceDataDir: candidate, srcDbPath: directDb }
  }
  const nestedLark = join(candidate, 'lark-bridge')
  const nestedLarkDb = findDbInDir(nestedLark)
  if (nestedLarkDb) {
    return { sourceHome: candidate, sourceDataDir: nestedLark, srcDbPath: nestedLarkDb }
  }
  const nestedWorkmate = join(candidate, 'workmate')
  const nestedWorkmateDb = findDbInDir(nestedWorkmate)
  if (nestedWorkmateDb) {
    return { sourceHome: candidate, sourceDataDir: nestedWorkmate, srcDbPath: nestedWorkmateDb }
  }

  // Fallback for pre-SQLite legacy JSON installations (`state.json` / `lark-bridge-state.json`).
  const directJson = findLegacyJsonInDir(candidate)
  if (directJson) {
    return { sourceDataDir: candidate, srcJsonPath: directJson }
  }
  const nestedLarkJson = findLegacyJsonInDir(nestedLark)
  if (nestedLarkJson) {
    return { sourceHome: candidate, sourceDataDir: nestedLark, srcJsonPath: nestedLarkJson }
  }
  const nestedWorkmateJson = findLegacyJsonInDir(nestedWorkmate)
  if (nestedWorkmateJson) {
    return { sourceHome: candidate, sourceDataDir: nestedWorkmate, srcJsonPath: nestedWorkmateJson }
  }

  throw new Error(
    `未在源路径中找到数据库或旧版 JSON 状态文件（已检查 ${candidate}、${nestedLark} 与 ${nestedWorkmate}）。请使用 --from 指定正确的源目录。`,
  )
}

function readLegacyJsonCounts(srcJsonPath: string): DshMigrationCounts {
  const parsedRaw = JSON.parse(readFileSync(srcJsonPath, 'utf8')) as unknown
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new Error(`旧版状态文件格式无效（根节点必须为 JSON 对象）：${srcJsonPath}`)
  }
  const parsed = parseLegacyStatePayload(parsedRaw as Record<string, unknown>)
  return {
    bots: parsed.bots.length,
    groups: parsed.groups.length,
    memories: 0,
    reminders: parsed.reminders.length,
    bindings: parsed.bindings.length,
  }
}

function safeTableCount(db: DatabaseSync, table: string): number {
  try {
    const exists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(table)
    if (!exists) return 0
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c?: number } | undefined
    return Number(row?.c ?? 0)
  } catch {
    return 0
  }
}

function readDbCounts(dbPath: string): DshMigrationCounts {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return {
      bots: safeTableCount(db, 'bots'),
      groups: safeTableCount(db, 'groups'),
      memories: safeTableCount(db, 'memory_entries'),
      reminders: safeTableCount(db, 'reminders'),
      bindings: safeTableCount(db, 'session_bindings'),
    }
  } finally {
    db.close()
  }
}

function snapshotSqliteDb(srcDbPath: string, destDbPath: string): void {
  const tmpDest = `${destDbPath}.migrating.${process.pid}.${Date.now()}`
  rmSync(tmpDest, { force: true })

  let usedVacuum = false
  try {
    const db = new DatabaseSync(srcDbPath, { readOnly: true })
    try {
      const escaped = tmpDest.replaceAll("'", "''")
      db.exec(`VACUUM INTO '${escaped}'`)
      usedVacuum = true
    } finally {
      db.close()
    }
  } catch {
    // Fallback below if read-only VACUUM INTO fails on WAL without shm write permission.
    rmSync(tmpDest, { force: true })
  }

  if (!usedVacuum) {
    cpSync(srcDbPath, tmpDest, { force: true })
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${srcDbPath}${suffix}`
      if (existsSync(sidecar)) {
        cpSync(sidecar, `${tmpDest}${suffix}`, { force: true })
      }
    }
    // Checkpoint the copied temporary DB cleanly into a standalone file and verify integrity.
    const copied = new DatabaseSync(tmpDest)
    try {
      copied.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      const rows = copied.prepare('PRAGMA integrity_check;').all() as Array<Record<string, unknown>>
      const ok =
        rows.length === 1 &&
        String(Object.values(rows[0] ?? {})[0] ?? '').toLowerCase() === 'ok'
      if (!ok) {
        const msg = rows.map((r) => String(Object.values(r)[0] ?? '')).join('; ')
        throw new Error(`迁移后的 SQLite 快照完整性校验失败：${msg || 'unknown error'}`)
      }
    } catch (err) {
      rmSync(tmpDest, { force: true })
      rmSync(`${tmpDest}-wal`, { force: true })
      rmSync(`${tmpDest}-shm`, { force: true })
      throw err
    } finally {
      copied.close()
    }
    rmSync(`${tmpDest}-wal`, { force: true })
    rmSync(`${tmpDest}-shm`, { force: true })
  }

  // Remove stale target WAL/SHM sidecars before swapping in the clean snapshot.
  rmSync(`${destDbPath}-wal`, { force: true })
  rmSync(`${destDbPath}-shm`, { force: true })
  renameSync(tmpDest, destDbPath)
  tightenFileMode(destDbPath)
}

const LEGACY_CLI_SUBCOMMANDS =
  'context|bots|chats|members|users|send|silence|history|message|memory|workday|reminder|worktree|schedule|db|lifecycle|plugin|doctor'
const LEGACY_CLI_COMMAND_RE = new RegExp(
  `(^|[\\s\`'"(;|&])(?:(?:~|\\/)[^\\s\`'"(;|&]*\\/)?(?:dsh-)?lark-bridge(?=\\s+(?:${LEGACY_CLI_SUBCOMMANDS})\\b)`,
  'g',
)
const LEGACY_PLUGIN_UPDATE_TARGET_RE =
  /\b(workmate\s+plugin\s+update\s+)(?:bridge|external-agents)(?=\s|$|[`'".,;)])/g

function rewriteLegacyCommandString(text: string): { readonly next: string; readonly changed: boolean } {
  let next = text.replace(LEGACY_CLI_COMMAND_RE, '$1workmate')
  next = next.replace(LEGACY_PLUGIN_UPDATE_TARGET_RE, '$1workmate')
  return { next, changed: next !== text }
}

function rewriteMigratedScheduleFile(schedulePath: string): string[] {
  if (!existsSync(schedulePath)) return []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(schedulePath, 'utf8'))
  } catch {
    return []
  }

  const rewritten: string[] = []
  let mutated = false

  const rewriteTextFields = (target: Record<string, unknown>): boolean => {
    let changed = false
    for (const key of ['prompt', 'message', 'instruction', 'command']) {
      if (typeof target[key] === 'string') {
        const res = rewriteLegacyCommandString(target[key] as string)
        if (res.changed) {
          target[key] = res.next
          changed = true
        }
      }
    }
    return changed
  }

  const visitEntry = (entry: Record<string, unknown>, fallbackId: string) => {
    const nestedRecord =
      entry.record && typeof entry.record === 'object' && !Array.isArray(entry.record)
        ? (entry.record as Record<string, unknown>)
        : undefined
    const label =
      (typeof nestedRecord?.title === 'string' && nestedRecord.title.trim()) ||
      (typeof entry.title === 'string' && entry.title.trim()) ||
      (typeof nestedRecord?.id === 'string' && nestedRecord.id.trim()) ||
      (typeof entry.id === 'string' && entry.id.trim()) ||
      fallbackId
    let entryChanged = rewriteTextFields(entry)
    if (nestedRecord && rewriteTextFields(nestedRecord)) {
      entryChanged = true
    }
    if (entryChanged) {
      mutated = true
      rewritten.push(label)
    }
  }

  const visitCollection = (collection: unknown, prefix = 'schedule') => {
    if (Array.isArray(collection)) {
      for (let i = 0; i < collection.length; i += 1) {
        const item = collection[i]
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          visitEntry(item as Record<string, unknown>, `${prefix}-${i}`)
        }
      }
    } else if (collection && typeof collection === 'object') {
      for (const [id, item] of Object.entries(collection as Record<string, unknown>)) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          visitEntry(item as Record<string, unknown>, id)
        }
      }
    }
  }

  if (Array.isArray(raw)) {
    visitCollection(raw)
  } else if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>
    const tables =
      rec.tables && typeof rec.tables === 'object' && !Array.isArray(rec.tables)
        ? (rec.tables as Record<string, unknown>)
        : undefined
    if (tables && tables.tasks && typeof tables.tasks === 'object') {
      visitCollection(tables.tasks)
    } else if (rec.schedules && typeof rec.schedules === 'object') {
      visitCollection(rec.schedules)
    } else {
      visitCollection(rec)
    }
  }

  if (mutated) {
    writeFileSync(schedulePath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
  }
  return rewritten
}

export function migrateFromDshHome(options: DshMigrationOptions = {}): DshMigrationReport {
  const { sourceHome, sourceDataDir, srcDbPath, srcJsonPath } = resolveSourcePaths(options.from)
  const targetHome = options.to?.trim()
    ? expandHome(options.to)
    : expandHome(process.env.WORKMATE_HOME?.trim() || join(homedir(), '.workmate'))
  const targetDataDir = join(targetHome, 'workmate')

  if (resolve(sourceDataDir) === resolve(targetDataDir)) {
    throw new Error(`源目录与目标目录相同（${sourceDataDir}），无需迁移。`)
  }

  const destDbPath = join(targetDataDir, DB_FILENAME)
  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const includeSessions = options.includeSessions ?? true

  if (existsSync(destDbPath) && !force && !dryRun) {
    throw new Error(
      `目标数据库已存在：${destDbPath}。如需覆盖（会自动备份旧库），请追加 --force。`,
    )
  }

  if (!dryRun) {
    const targetLock = inspectInstanceLockFile(targetDataDir)
    if (targetLock.locked && targetLock.alive) {
      throw new Error(
        `目标 WorkMate 实例正在运行（PID=${targetLock.pid}），为避免破坏活动中的 SQLite 数据库，已拒绝写入。请先停止目标实例后再执行迁移。`,
      )
    }
  }

  const counts = srcDbPath ? readDbCounts(srcDbPath) : readLegacyJsonCounts(srcJsonPath!)
  const copiedItems: string[] = [DB_FILENAME]
  const skippedItems: string[] = []

  const skipJsonSourceNames = srcJsonPath ? new Set<string>(LEGACY_SOURCE_JSON_FILENAMES) : undefined
  const companionEntries = readdirSync(sourceDataDir).sort()
  const plannedCompanions: string[] = []
  for (const entry of companionEntries) {
    if (
      SKIP_EPHEMERAL_ENTRIES.has(entry) ||
      entry.includes('.migrated.') ||
      skipJsonSourceNames?.has(entry)
    ) {
      if (entry !== DB_FILENAME) skippedItems.push(entry)
      continue
    }
    plannedCompanions.push(entry)
    copiedItems.push(entry)
  }

  const homeExtraDirs: Array<{
    readonly rel: string
    readonly src: string
    readonly dest: string
    readonly sensitiveFile?: boolean
  }> = []
  if (sourceHome) {
    const extSrc = join(sourceHome, 'external-agents')
    if (existsSync(extSrc) && statSync(extSrc).isDirectory()) {
      homeExtraDirs.push({
        rel: 'external-agents',
        src: extSrc,
        dest: join(targetHome, 'external-agents'),
      })
      copiedItems.push('external-agents/')
    }
    for (const fileName of [
      '.credentials.yaml',
      'cordis.patch.yml',
      'cordis.patch.yml.arkcli-custom.json',
    ]) {
      const srcFile = join(sourceHome, fileName)
      if (existsSync(srcFile) && statSync(srcFile).isFile()) {
        homeExtraDirs.push({
          rel: fileName,
          src: srcFile,
          dest: join(targetHome, fileName),
          sensitiveFile: true,
        })
        copiedItems.push(fileName)
      }
    }
    // Always migrate `storages/` (schedules, workspaces, permissions) even when `--no-sessions` is passed.
    const storagesSrc = join(sourceHome, 'storages')
    if (existsSync(storagesSrc) && statSync(storagesSrc).isDirectory()) {
      homeExtraDirs.push({
        rel: 'storages',
        src: storagesSrc,
        dest: join(targetHome, 'storages'),
      })
      copiedItems.push('storages/')
    }
    if (includeSessions) {
      for (const dirName of ['sessions', 'attachments']) {
        const srcDir = join(sourceHome, dirName)
        if (existsSync(srcDir) && statSync(srcDir).isDirectory()) {
          homeExtraDirs.push({
            rel: dirName,
            src: srcDir,
            dest: join(targetHome, dirName),
          })
          copiedItems.push(`${dirName}/`)
        }
      }
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      ...(sourceHome ? { sourceHome } : {}),
      sourceDataDir,
      targetHome,
      targetDataDir,
      counts,
      copiedItems,
      skippedItems,
    }
  }

  mkdirSync(targetDataDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(targetDataDir, 0o700)
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
  }

  let backupPath: string | undefined
  if (existsSync(destDbPath)) {
    const backupDir = join(targetDataDir, 'backups')
    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupPath = join(backupDir, `pre-migrate-${stamp}.db`)
    snapshotSqliteDb(destDbPath, backupPath)
  }

  // Remove any stale endpoint/lock artifacts from previous runs before writing new data.
  rmSync(join(targetDataDir, 'cli-endpoint.json'), { force: true })

  // 1. Snapshot SQLite database atomically (or convert pre-SQLite legacy JSON into target DB, strictly non-destructive to source)
  if (srcDbPath) {
    snapshotSqliteDb(srcDbPath, destDbPath)
  } else if (srcJsonPath) {
    const jsonReport = migrateLegacyJsonToSqlite(targetDataDir, {
      legacyPath: srcJsonPath,
      archiveLegacy: false,
      force: true,
    })
    if (!jsonReport?.ok || !existsSync(destDbPath)) {
      throw new Error(`旧版 JSON 状态文件转换为 SQLite 失败：${srcJsonPath}`)
    }
  }

  let rewrittenSchedules: string[] = []
  try {
    if (options.disableBots) {
      const targetDb = new DatabaseSync(destDbPath)
      try {
        const rows = targetDb.prepare(`SELECT id, config_json FROM bots`).all() as Array<{
          id: string
          config_json: string
        }>
        const updateStmt = targetDb.prepare(`UPDATE bots SET enabled = 0, config_json = ? WHERE id = ?`)
        for (const row of rows) {
          try {
            const cfg = JSON.parse(row.config_json) as Record<string, unknown>
            cfg.enabled = false
            updateStmt.run(JSON.stringify(cfg), row.id)
          } catch {
            updateStmt.run(row.config_json, row.id)
          }
        }
      } finally {
        targetDb.close()
      }
    }

    // 2. Copy companion directories/files (memory mirrors, media, Open Platform session, etc.)
    for (const entry of plannedCompanions) {
      const srcPath = join(sourceDataDir, entry)
      const destPath = join(targetDataDir, entry)
      cpSync(srcPath, destPath, { recursive: true, force: true })
      if (SENSITIVE_FILENAMES.has(entry) && process.platform !== 'win32') {
        try {
          chmodSync(destPath, 0o600)
        } catch {
          // Ignore chmod failure on unsupported filesystems.
        }
      }
    }

    // 3. Copy external-agents profiles, LLM credentials/config, and (optionally) session history when migrating from DSH home
    for (const item of homeExtraDirs) {
      cpSync(item.src, item.dest, { recursive: true, force: true })
      if (item.sensitiveFile && process.platform !== 'win32') {
        try {
          chmodSync(item.dest, 0o600)
        } catch {
          // Ignore chmod failure on unsupported filesystems.
        }
      }
    }

    // 4. Rewrite legacy `lark-bridge` CLI commands in migrated schedules so scheduled patrols continue working.
    if (options.rewriteLegacyCliCommands !== false && sourceHome) {
      rewrittenSchedules = rewriteMigratedScheduleFile(join(targetHome, 'storages', 'schedule.json'))
    }
  } catch (err) {
    if (backupPath && existsSync(backupPath)) {
      try {
        snapshotSqliteDb(backupPath, destDbPath)
      } catch {
        // Best-effort rollback of target DB.
      }
    }
    throw err
  }

  // Verify target database is readable after migration
  const verifiedCounts = readDbCounts(destDbPath)

  return {
    ok: true,
    dryRun: false,
    ...(sourceHome ? { sourceHome } : {}),
    sourceDataDir,
    targetHome,
    targetDataDir,
    counts: verifiedCounts,
    copiedItems,
    skippedItems,
    ...(rewrittenSchedules.length > 0 ? { rewrittenSchedules } : {}),
    ...(backupPath ? { backupPath } : {}),
  }
}
