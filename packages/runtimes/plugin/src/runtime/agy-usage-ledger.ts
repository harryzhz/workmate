import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ExternalUsageLedgerEntry, ExternalUsageLedgerSnapshot } from '../types.js'
import { resolveAgyGeminiDir } from './acp-pool.js'
import {
  effectiveTokenTotal,
  maxTokenUsageWatermark,
  mergeTokenUsage,
  normalizeDisjointTokenUsage,
  subtractDisjointTokenUsage,
  ZERO_TOKEN_USAGE,
} from './usage-math.js'

const SAFE_AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_SUBAGENT_DEPTH = 6
const MAX_SUBAGENTS_PER_SESSION = 200
const MAX_TRACKED_LIVE_SESSIONS = 500
const SQLITE_READ_TIMEOUT_MS = 500

interface ProtobufField {
  readonly fieldNumber: number
  readonly wireType: 0 | 2
  readonly varint?: bigint
  readonly bytes?: Uint8Array
}

/**
 * Minimal zero-dependency protobuf wire reader for Antigravity step metadata.
 * Uses BigInt for varints so 64-bit timestamps and counters never truncate at 32 bits.
 */
export function decodeProtobufFields(buf: Uint8Array): ProtobufField[] {
  const fields: ProtobufField[] = []
  let i = 0
  const len = buf.length
  while (i < len) {
    let tag = 0n
    let shift = 0n
    let valid = false
    while (i < len && shift <= 63n) {
      const b = buf[i++]!
      tag |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) {
        valid = true
        break
      }
      shift += 7n
    }
    if (!valid) break
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNumber <= 0) break

    if (wireType === 0) {
      let val = 0n
      let vShift = 0n
      let ok = false
      while (i < len && vShift <= 63n) {
        const b = buf[i++]!
        val |= BigInt(b & 0x7f) << vShift
        if ((b & 0x80) === 0) {
          ok = true
          break
        }
        vShift += 7n
      }
      if (!ok) break
      fields.push({ fieldNumber, wireType: 0, varint: val })
    } else if (wireType === 1) {
      if (i + 8 > len) break
      i += 8
    } else if (wireType === 2) {
      let byteLen = 0n
      let lShift = 0n
      let ok = false
      while (i < len && lShift <= 35n) {
        const b = buf[i++]!
        byteLen |= BigInt(b & 0x7f) << lShift
        if ((b & 0x80) === 0) {
          ok = true
          break
        }
        lShift += 7n
      }
      const nLen = Number(byteLen)
      if (!ok || !Number.isSafeInteger(nLen) || nLen < 0 || i + nLen > len) break
      fields.push({ fieldNumber, wireType: 2, bytes: buf.subarray(i, i + nLen) })
      i += nLen
    } else if (wireType === 5) {
      if (i + 4 > len) break
      i += 4
    } else {
      break
    }
  }
  return fields
}

function toSafeCount(val: bigint | undefined): number {
  if (val === undefined || val <= 0n) return 0
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) return 0
  return Number(val)
}

/**
 * Extracts per-step timestamp and disjoint LLM token usage from Antigravity
 * `steps.metadata` protobuf blobs (`f1.f1` = unix seconds; `f9` = ModelUsage:
 * `f2` uncached input, `f3` output incl. thoughts, `f5` cache read, `f9` thoughts).
 */
export function parseAgyStepMetadataUsage(
  meta: Uint8Array,
  fallbackTimestampMs: number,
): ExternalUsageLedgerEntry | undefined {
  let timestampMs = fallbackTimestampMs
  let usageBlob: Uint8Array | undefined

  for (const field of decodeProtobufFields(meta)) {
    if (field.fieldNumber === 1 && field.wireType === 2 && field.bytes) {
      for (const tsField of decodeProtobufFields(field.bytes)) {
        if (tsField.fieldNumber === 1 && tsField.wireType === 0) {
          const sec = toSafeCount(tsField.varint)
          if (sec > 1_000_000_000 && sec < 10_000_000_000) {
            timestampMs = sec * 1000
          }
          break
        }
      }
    } else if (field.fieldNumber === 9 && field.wireType === 2 && field.bytes) {
      usageBlob = field.bytes
    }
  }

  if (!usageBlob) return undefined

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let reasoningTokens = 0

  for (const uf of decodeProtobufFields(usageBlob)) {
    if (uf.wireType !== 0) continue
    switch (uf.fieldNumber) {
      case 2:
        inputTokens = toSafeCount(uf.varint)
        break
      case 3:
        outputTokens = toSafeCount(uf.varint)
        break
      case 5:
        cacheReadTokens = toSafeCount(uf.varint)
        break
      case 9:
        reasoningTokens = toSafeCount(uf.varint)
        break
      default:
        break
    }
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens
  if (totalTokens === 0 && reasoningTokens === 0) return undefined

  return {
    timestampMs,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens,
      totalTokens,
    },
  }
}

function isSafeConversationId(id: string): boolean {
  return SAFE_AGY_CONVERSATION_ID_RE.test(id) && !id.includes('..')
}

function readAgySingleConversationEntries(
  dbPath: string,
  isSubagent: boolean,
  options?: { readonly sinceMs?: number; readonly untilMs?: number },
): ExternalUsageLedgerEntry[] {
  if (!existsSync(dbPath)) return []
  let fallbackMs = Date.now()
  try {
    fallbackMs = Math.round(statSync(dbPath).mtimeMs)
  } catch {
    return []
  }

  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_READ_TIMEOUT_MS })
    const rows = db
      .prepare('SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC')
      .all() as Array<{ metadata?: Uint8Array | Buffer | null }>

    const entries: ExternalUsageLedgerEntry[] = []
    for (const row of rows) {
      if (!row.metadata) continue
      const parsed = parseAgyStepMetadataUsage(row.metadata, fallbackMs)
      if (!parsed) continue
      if (options?.sinceMs !== undefined && parsed.timestampMs < options.sinceMs) continue
      if (options?.untilMs !== undefined && parsed.timestampMs >= options.untilMs) continue
      entries.push(isSubagent ? { ...parsed, isSubagent: true } : parsed)
    }
    return entries
  } catch {
    // Non-fatal: active DB may be mid-init or schema-incompatible; caller degrades to ACP usage.
    return []
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

/**
 * Discovers all direct and nested subagent conversation IDs spawned from `rootId`
 * inside the same Antigravity isolated `appDataDir`.
 */
export function findAgyDescendantConversationIds(
  appDataDir: string,
  rootId: string,
): readonly string[] {
  if (!isSafeConversationId(rootId)) return []
  const summaryPath = join(appDataDir, 'conversation_summaries.db')
  if (!existsSync(summaryPath)) return []

  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(summaryPath, { readOnly: true, timeout: SQLITE_READ_TIMEOUT_MS })
    const rows = db
      .prepare(
        "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id != ''",
      )
      .all() as Array<{ conversation_id?: string; parent_conversation_id?: string }>

    const childrenByParent = new Map<string, string[]>()
    for (const row of rows) {
      const child = row.conversation_id?.trim() ?? ''
      const parent = row.parent_conversation_id?.trim() ?? ''
      if (!child || !parent || !isSafeConversationId(child)) continue
      let list = childrenByParent.get(parent)
      if (!list) {
        list = []
        childrenByParent.set(parent, list)
      }
      list.push(child)
    }

    const visited = new Set<string>([rootId])
    const descendants: string[] = []
    let frontier: string[] = [rootId]

    for (let depth = 0; depth < MAX_SUBAGENT_DEPTH && frontier.length > 0; depth += 1) {
      const nextFrontier: string[] = []
      for (const parentId of frontier) {
        const kids = childrenByParent.get(parentId)
        if (!kids) continue
        for (const kid of kids) {
          if (visited.has(kid)) continue
          visited.add(kid)
          descendants.push(kid)
          nextFrontier.push(kid)
          if (descendants.length >= MAX_SUBAGENTS_PER_SESSION) {
            return descendants
          }
        }
      }
      frontier = nextFrontier
    }
    return descendants
  } catch {
    // Non-fatal: summary DB may not exist yet for brand-new isolated dirs.
    return []
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

export interface AgyUsageLedgerReadOptions {
  readonly preferredAppDataDir?: string
  readonly geminiDir?: string
  readonly scopeKey?: string
  readonly sinceMs?: number
  readonly untilMs?: number
}

/**
 * Resolves which WorkMate-managed `dsh-agy-*` isolated directory owns `externalId`.
 * Never scans personal `antigravity-cli` or ephemeral `dsh-agy-probe-*` directories.
 */
export function locateAgyConversationAppDataDir(
  externalId: string,
  options: Pick<AgyUsageLedgerReadOptions, 'preferredAppDataDir' | 'geminiDir' | 'scopeKey'> = {},
): string | undefined {
  const cleanId = externalId.trim()
  if (!isSafeConversationId(cleanId)) return undefined

  if (options.preferredAppDataDir) {
    const preferredDb = join(options.preferredAppDataDir, 'conversations', `${cleanId}.db`)
    if (existsSync(preferredDb)) return options.preferredAppDataDir
  }

  const geminiDir = options.geminiDir ?? resolveAgyGeminiDir()
  if (!existsSync(geminiDir)) return undefined

  const scopePrefix = options.scopeKey
    ? `dsh-agy-${createHash('sha256').update(resolve(options.scopeKey)).digest('hex').slice(0, 8)}-`
    : ''

  let dirNames: string[]
  try {
    dirNames = readdirSync(geminiDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('dsh-agy-') && !d.name.startsWith('dsh-agy-probe-'))
      .map((d) => d.name)
  } catch {
    return undefined
  }

  if (scopePrefix) {
    dirNames.sort((a, b) => {
      const aMatch = a.startsWith(scopePrefix) ? 0 : 1
      const bMatch = b.startsWith(scopePrefix) ? 0 : 1
      return aMatch - bMatch || a.localeCompare(b)
    })
  }

  for (const name of dirNames) {
    const candidateDir = join(geminiDir, name)
    if (existsSync(join(candidateDir, 'conversations', `${cleanId}.db`))) {
      return candidateDir
    }
  }
  return undefined
}

/**
 * Reads authoritative cumulative token usage for an Antigravity conversation and all
 * of its descendant subagent conversations from its isolated local SQLite store.
 */
export function readAgyUsageLedger(
  externalId: string,
  options: AgyUsageLedgerReadOptions = {},
): ExternalUsageLedgerSnapshot | undefined {
  const cleanId = externalId.trim()
  if (!isSafeConversationId(cleanId)) return undefined

  const appDataDir = locateAgyConversationAppDataDir(cleanId, options)
  if (!appDataDir) return undefined

  const entries: ExternalUsageLedgerEntry[] = []
  const rootEntries = readAgySingleConversationEntries(
    join(appDataDir, 'conversations', `${cleanId}.db`),
    false,
    options,
  )
  entries.push(...rootEntries)

  const descendants = findAgyDescendantConversationIds(appDataDir, cleanId)
  for (const subId of descendants) {
    const subEntries = readAgySingleConversationEntries(
      join(appDataDir, 'conversations', `${subId}.db`),
      true,
      options,
    )
    entries.push(...subEntries)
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

export interface AgyLiveUsageReconcilerOptions {
  readonly readLedger?: (externalId: string, appDataDir: string) => ExternalUsageLedgerSnapshot | undefined
}

/**
 * Per-session high-water ledger tracker for live Antigravity ACP turns.
 * Recovers token usage lost by upstream ACP protocol gaps:
 *  - mid-turn concurrent-prompt steering (pre-steer steps dropped by ACP);
 *  - timed-out, aborted, or errored turns (ACP omits cumulative usage);
 *  - descendant subagent conversations (`invoke_subagent` / `swarm` / `run_workflow`).
 */
export class AgyLiveUsageReconciler {
  private readonly reportedWatermarks = new Map<string, TokenUsage>()
  private readonly readLedgerFn: (
    externalId: string,
    appDataDir: string,
  ) => ExternalUsageLedgerSnapshot | undefined

  constructor(options: AgyLiveUsageReconcilerOptions = {}) {
    this.readLedgerFn =
      options.readLedger ??
      ((externalId, appDataDir) => readAgyUsageLedger(externalId, { preferredAppDataDir: appDataDir }))
  }

  private keyOf(appDataDir: string, externalId: string): string {
    return `${appDataDir}::${externalId}`
  }

  private setWatermark(key: string, usage: TokenUsage): void {
    this.reportedWatermarks.delete(key)
    this.reportedWatermarks.set(key, usage)
    while (this.reportedWatermarks.size > MAX_TRACKED_LIVE_SESSIONS) {
      const oldest = this.reportedWatermarks.keys().next().value
      if (oldest === undefined) break
      this.reportedWatermarks.delete(oldest)
    }
  }

  /**
   * Captures the cumulative baseline before a turn starts. On cold resume (no in-memory
   * watermark yet), seeds the baseline from disk so prior turns are never double-counted.
   */
  beginTurn(appDataDir: string, externalId: string): TokenUsage {
    const key = this.keyOf(appDataDir, externalId)
    const existing = this.reportedWatermarks.get(key)
    if (existing) {
      this.setWatermark(key, existing)
      return existing
    }
    const current = this.readLedgerFn(externalId, appDataDir)?.totalUsage ?? ZERO_TOKEN_USAGE
    this.setWatermark(key, current)
    return current
  }

  /**
   * Reconciles the turn's ACP-reported usage against the local Antigravity SQLite ledger
   * and returns the authoritative turn delta (preferring the ledger whenever it captures
   * additional billed tokens such as pre-steer steps, subagents, or aborted-turn steps).
   */
  reconcileTurnEnd(
    appDataDir: string,
    externalId: string,
    baseline: TokenUsage,
    acpUsage?: TokenUsage,
  ): TokenUsage | undefined {
    const key = this.keyOf(appDataDir, externalId)
    const acpNormalized = acpUsage ? normalizeDisjointTokenUsage(acpUsage) : undefined
    const afterTotal = this.readLedgerFn(externalId, appDataDir)?.totalUsage
    const ledgerDelta = afterTotal ? subtractDisjointTokenUsage(afterTotal, baseline) : undefined

    const acpTotal = effectiveTokenTotal(acpNormalized)
    const ledgerTotal = effectiveTokenTotal(ledgerDelta)
    const finalUsage = ledgerTotal > acpTotal ? ledgerDelta : acpNormalized

    const nextWatermark = maxTokenUsageWatermark(
      afterTotal ?? baseline,
      finalUsage ? mergeTokenUsage(baseline, finalUsage) : baseline,
    )
    this.setWatermark(key, nextWatermark)

    return finalUsage && effectiveTokenTotal(finalUsage) > 0 ? finalUsage : undefined
  }

  clear(): void {
    this.reportedWatermarks.clear()
  }
}
