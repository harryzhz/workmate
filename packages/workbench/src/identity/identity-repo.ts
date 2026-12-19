import { randomUUID } from 'node:crypto'
import type { BridgeDatabase } from '../storage/database.js'
import {
  DEFAULT_IDENTITY_SANDBOX_CONFIG,
  IdentitySandboxConfigSchema,
  MemberGitRulesArraySchema,
  type IdentityAuditAction,
  type IdentityAuditEventRecord,
  type IdentityAuditOutcome,
  type IdentitySandboxConfig,
  type MemberGitRule,
  type MemberIdentityRecord,
  type MemberIdentityStatus,
  type MemberToolAuthMeta,
  type MemberToolGrantRecord,
  type MemberToolGrantStatus,
} from './types.js'

const IDENTITY_CONFIG_META_KEY = 'identity_sandbox_config_json'
export const MAX_IDENTITY_AUDIT_EVENTS = 5_000
export const IDENTITY_RESOLVE_ALLOWED_DEDUP_WINDOW_MS = 10 * 60_000
export const PENDING_AUTH_FALLBACK_TTL_MS = 24 * 60 * 60_000
const MAX_RESOLVE_DEDUP_ENTRIES = 2_000
const AUDIT_PRUNE_CHECK_EVERY = 64

interface MemberRow {
  union_id: string
  slug: string
  display_name: string
  git_name: string | null
  git_email: string | null
  git_rules_json: string | null
  status: string
  created_at_ms: number
  updated_at_ms: number
}

interface GrantRow {
  union_id: string
  tool_name: string
  status: string
  auth_meta_json: string | null
  verified_at_ms: number | null
  updated_at_ms: number
}

interface AuditRow {
  seq: number
  id: string
  union_id: string | null
  member_slug: string | null
  tool_name: string
  action: string
  outcome: string
  reason: string | null
  session_id: string | null
  bot_id: string | null
  chat_id: string | null
  created_at_ms: number
}

function parseGitRules(raw: string | null | undefined): MemberGitRule[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = MemberGitRulesArraySchema.safeParse(JSON.parse(raw))
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined
  } catch {
    // Ignore malformed git rules JSON defensively.
    return undefined
  }
}

function rowToMember(row: MemberRow): MemberIdentityRecord {
  const status: MemberIdentityStatus = row.status === 'disabled' ? 'disabled' : 'active'
  const gitRules = parseGitRules(row.git_rules_json)
  return {
    unionId: row.union_id,
    slug: row.slug,
    displayName: row.display_name,
    ...(row.git_name ? { gitName: row.git_name } : {}),
    ...(row.git_email ? { gitEmail: row.git_email } : {}),
    ...(gitRules ? { gitRules } : {}),
    status,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  }
}

function parseAuthMeta(raw: string | null): MemberToolAuthMeta | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as MemberToolAuthMeta
  } catch {
    // Ignore malformed metadata JSON defensively.
    return undefined
  }
}

function rowToGrant(row: GrantRow): MemberToolGrantRecord {
  const status: MemberToolGrantStatus =
    row.status === 'authorized' ||
    row.status === 'pending' ||
    row.status === 'expired' ||
    row.status === 'revoked'
      ? row.status
      : 'pending'
  const authMeta = parseAuthMeta(row.auth_meta_json)
  return {
    unionId: row.union_id,
    toolName: row.tool_name,
    status,
    ...(authMeta ? { authMeta } : {}),
    ...(typeof row.verified_at_ms === 'number' ? { verifiedAtMs: row.verified_at_ms } : {}),
    updatedAtMs: row.updated_at_ms,
  }
}

function rowToAudit(row: AuditRow): IdentityAuditEventRecord {
  return {
    seq: row.seq,
    id: row.id,
    ...(row.union_id ? { unionId: row.union_id } : {}),
    ...(row.member_slug ? { memberSlug: row.member_slug } : {}),
    toolName: row.tool_name,
    action: row.action as IdentityAuditAction,
    outcome: row.outcome as IdentityAuditOutcome,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.bot_id ? { botId: row.bot_id } : {}),
    ...(row.chat_id ? { chatId: row.chat_id } : {}),
    createdAtMs: row.created_at_ms,
  }
}

/**
 * Scrubs sensitive ephemeral auth fields (`deviceCode`, `userCode`, `verificationUrl`,
 * `completeToken`, `stateToken`, `qrAscii`) from expired `pending` grants and transitions
 * them to `expired`. Shared SSOT invoked by `IdentityRepo`, startup/periodic maintenance,
 * Dreaming tail, and `workmate db compact`.
 */
export function purgeExpiredPendingAuthMeta(db: BridgeDatabase, nowMs = Date.now()): number {
  const rows = db
    .prepare(
      `SELECT union_id, tool_name, auth_meta_json, updated_at_ms
       FROM member_tool_grants
       WHERE status = 'pending'`,
    )
    .all() as unknown as Array<{
    union_id: string
    tool_name: string
    auth_meta_json: string | null
    updated_at_ms: number
  }>
  if (rows.length === 0) return 0

  const staleFallbackCutoffMs = nowMs - PENDING_AUTH_FALLBACK_TTL_MS
  let purged = 0
  const updateStmt = db.prepare(
    `UPDATE member_tool_grants
     SET status = 'expired', auth_meta_json = ?, updated_at_ms = ?
     WHERE union_id = ? AND tool_name = ? AND status = 'pending'`,
  )
  db.transaction(() => {
    for (const row of rows) {
      const meta = parseAuthMeta(row.auth_meta_json)
      const expiresAtMs =
        typeof meta?.expiresAtMs === 'number' && Number.isFinite(meta.expiresAtMs)
          ? meta.expiresAtMs
          : undefined
      const isExpired =
        (expiresAtMs !== undefined && expiresAtMs < nowMs) ||
        Number(row.updated_at_ms) < staleFallbackCutoffMs
      if (!isExpired) continue

      const scrubbedMeta: MemberToolAuthMeta = {
        ...(meta?.accountLabel ? { accountLabel: meta.accountLabel } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        lastMessage: '授权会话已过期，临时凭据已自动擦除',
      }
      const res = updateStmt.run(JSON.stringify(scrubbedMeta), nowMs, row.union_id, row.tool_name)
      if (Number(res.changes ?? 0) > 0) {
        purged += 1
      }
    }
  })
  return purged
}

export interface RecordIdentityAuditInput {
  readonly unionId?: string
  readonly memberSlug?: string
  readonly toolName: string
  readonly action: IdentityAuditAction
  readonly outcome: IdentityAuditOutcome
  readonly reason?: string
  readonly sessionId?: string
  readonly botId?: string
  readonly chatId?: string
}

export interface ListIdentityAuditOptions {
  readonly unionId?: string
  readonly toolName?: string
  readonly outcome?: IdentityAuditOutcome
  readonly limit?: number
}

export class IdentityRepo {
  private configCache: IdentitySandboxConfig | null = null
  private auditWriteCount = 0
  private readonly resolveAllowedLastPersistMs = new Map<string, number>()
  private throttledResolveAllowedCount = 0

  constructor(private readonly db: BridgeDatabase) {}

  getThrottledResolveAllowedCount(): number {
    return this.throttledResolveAllowedCount
  }

  getConfig(): IdentitySandboxConfig {
    if (this.configCache) return this.configCache
    const raw = this.db.getMeta(IDENTITY_CONFIG_META_KEY)
    if (!raw) {
      this.configCache = DEFAULT_IDENTITY_SANDBOX_CONFIG
      return this.configCache
    }
    try {
      const parsed = IdentitySandboxConfigSchema.safeParse(JSON.parse(raw))
      this.configCache = parsed.success ? parsed.data : DEFAULT_IDENTITY_SANDBOX_CONFIG
    } catch {
      this.configCache = DEFAULT_IDENTITY_SANDBOX_CONFIG
    }
    return this.configCache
  }

  saveConfig(next: IdentitySandboxConfig): IdentitySandboxConfig {
    const validated = IdentitySandboxConfigSchema.parse(next)
    this.db.setMeta(IDENTITY_CONFIG_META_KEY, JSON.stringify(validated))
    this.configCache = validated
    return validated
  }

  getMember(unionId: string): MemberIdentityRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM member_identities WHERE union_id = ?')
      .get(unionId.trim()) as MemberRow | undefined
    return row ? rowToMember(row) : undefined
  }

  getMemberBySlug(slug: string): MemberIdentityRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM member_identities WHERE slug = ?')
      .get(slug.trim().toLowerCase()) as MemberRow | undefined
    return row ? rowToMember(row) : undefined
  }

  listMembers(): MemberIdentityRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM member_identities ORDER BY created_at_ms ASC')
      .all() as unknown as MemberRow[]
    return rows.map(rowToMember)
  }

  listAllSlugs(): Set<string> {
    const rows = this.db
      .prepare('SELECT slug FROM member_identities')
      .all() as unknown as Array<{ slug: string }>
    return new Set(rows.map((r) => r.slug))
  }

  upsertMember(input: {
    readonly unionId: string
    readonly slug: string
    readonly displayName: string
    readonly gitName?: string
    readonly gitEmail?: string
    readonly gitRules?: readonly MemberGitRule[]
    readonly status?: MemberIdentityStatus
  }): MemberIdentityRecord {
    const now = Date.now()
    const existing = this.getMember(input.unionId)
    const status: MemberIdentityStatus = input.status ?? existing?.status ?? 'active'
    const displayName = input.displayName.trim() || existing?.displayName || ''
    const gitName = input.gitName !== undefined ? input.gitName.trim() || null : existing?.gitName ?? null
    const gitEmail =
      input.gitEmail !== undefined ? input.gitEmail.trim() || null : existing?.gitEmail ?? null
    const validatedRules =
      input.gitRules !== undefined ? MemberGitRulesArraySchema.parse(input.gitRules) : existing?.gitRules
    const gitRulesJson =
      validatedRules && validatedRules.length > 0 ? JSON.stringify(validatedRules) : null

    if (existing) {
      this.db
        .prepare(
          `UPDATE member_identities
             SET slug = ?, display_name = ?, git_name = ?, git_email = ?, git_rules_json = ?, status = ?, updated_at_ms = ?
           WHERE union_id = ?`,
        )
        .run(input.slug, displayName, gitName, gitEmail, gitRulesJson, status, now, input.unionId)
    } else {
      this.db
        .prepare(
          `INSERT INTO member_identities
             (union_id, slug, display_name, git_name, git_email, git_rules_json, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.unionId,
          input.slug,
          displayName,
          gitName,
          gitEmail,
          gitRulesJson,
          status,
          now,
          now,
        )
    }
    return this.getMember(input.unionId)!
  }

  getGrant(unionId: string, toolName: string): MemberToolGrantRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM member_tool_grants WHERE union_id = ? AND tool_name = ?')
      .get(unionId, toolName) as GrantRow | undefined
    return row ? rowToGrant(row) : undefined
  }

  listGrantsForMember(unionId: string): MemberToolGrantRecord[] {
    this.purgeExpiredPendingAuthMeta()
    const rows = this.db
      .prepare('SELECT * FROM member_tool_grants WHERE union_id = ? ORDER BY tool_name ASC')
      .all(unionId) as unknown as GrantRow[]
    return rows.map(rowToGrant)
  }

  listAllGrants(): MemberToolGrantRecord[] {
    this.purgeExpiredPendingAuthMeta()
    const rows = this.db
      .prepare('SELECT * FROM member_tool_grants ORDER BY union_id ASC, tool_name ASC')
      .all() as unknown as GrantRow[]
    return rows.map(rowToGrant)
  }

  purgeExpiredPendingAuthMeta(nowMs = Date.now()): number {
    return purgeExpiredPendingAuthMeta(this.db, nowMs)
  }

  upsertGrant(input: {
    readonly unionId: string
    readonly toolName: string
    readonly status: MemberToolGrantStatus
    readonly authMeta?: MemberToolAuthMeta
    readonly verifiedAtMs?: number
  }): MemberToolGrantRecord {
    const now = Date.now()
    const existing = this.getGrant(input.unionId, input.toolName)
    const verifiedAtMs =
      input.verifiedAtMs !== undefined
        ? input.verifiedAtMs
        : input.status === 'authorized'
          ? now
          : existing?.verifiedAtMs ?? null
    const authMetaJson = input.authMeta ? JSON.stringify(input.authMeta) : null
    this.db
      .prepare(
        `INSERT INTO member_tool_grants (union_id, tool_name, status, auth_meta_json, verified_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(union_id, tool_name) DO UPDATE SET
           status = excluded.status,
           auth_meta_json = excluded.auth_meta_json,
           verified_at_ms = excluded.verified_at_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(input.unionId, input.toolName, input.status, authMetaJson, verifiedAtMs, now)
    return this.getGrant(input.unionId, input.toolName)!
  }

  deleteGrants(unionId: string, toolName?: string): number {
    const res = toolName
      ? this.db
          .prepare('DELETE FROM member_tool_grants WHERE union_id = ? AND tool_name = ?')
          .run(unionId, toolName)
      : this.db.prepare('DELETE FROM member_tool_grants WHERE union_id = ?').run(unionId)
    return Number(res.changes ?? 0)
  }

  /**
   * Look up canonical Feishu `union_id` from `telemetry_sender_profiles` when a turn
   * only carries `(botId, openId)`.
   */
  resolveUnionIdFromOpenId(
    botId: string | undefined,
    openId: string | undefined,
  ): { readonly unionId?: string; readonly name?: string } {
    const cleanOpenId = openId?.trim()
    if (!cleanOpenId) return {}
    if (botId?.trim()) {
      const exact = this.db
        .prepare(
          `SELECT union_id, name FROM telemetry_sender_profiles
            WHERE bot_id = ? AND open_id = ? LIMIT 1`,
        )
        .get(botId.trim(), cleanOpenId) as { union_id?: string; name?: string } | undefined
      if (exact?.union_id?.trim()) {
        return {
          unionId: exact.union_id.trim(),
          ...(exact.name?.trim() ? { name: exact.name.trim() } : {}),
        }
      }
    }
    const fallback = this.db
      .prepare(
        `SELECT union_id, name FROM telemetry_sender_profiles
          WHERE open_id = ? AND union_id IS NOT NULL AND union_id != ''
          ORDER BY updated_at_ms DESC LIMIT 1`,
      )
      .get(cleanOpenId) as { union_id?: string; name?: string } | undefined
    return {
      ...(fallback?.union_id?.trim() ? { unionId: fallback.union_id.trim() } : {}),
      ...(fallback?.name?.trim() ? { name: fallback.name.trim() } : {}),
    }
  }

  recordAudit(input: RecordIdentityAuditInput, nowMs = Date.now()): IdentityAuditEventRecord {
    const id = `ida_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const now = nowMs

    // Throttle high-frequency routine `resolve/allowed` writes per `(unionId, toolName, sessionId)`
    // within a 10-minute window so critical security audits (`denied`, `auth_required`, `grant`,
    // `auth_begin`, `auth_complete`, `revoke`, `reset`, `error`) survive for weeks without churn.
    if (input.action === 'resolve' && input.outcome === 'allowed') {
      const dedupKey = `${input.unionId ?? ''}\u0000${input.toolName}\u0000${input.sessionId ?? ''}`
      const lastMs = this.resolveAllowedLastPersistMs.get(dedupKey)
      if (lastMs !== undefined && now - lastMs < IDENTITY_RESOLVE_ALLOWED_DEDUP_WINDOW_MS) {
        this.throttledResolveAllowedCount += 1
        return {
          seq: 0,
          id,
          ...(input.unionId ? { unionId: input.unionId } : {}),
          ...(input.memberSlug ? { memberSlug: input.memberSlug } : {}),
          toolName: input.toolName,
          action: input.action,
          outcome: input.outcome,
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.botId ? { botId: input.botId } : {}),
          ...(input.chatId ? { chatId: input.chatId } : {}),
          createdAtMs: now,
        }
      }
      this.resolveAllowedLastPersistMs.delete(dedupKey)
      this.resolveAllowedLastPersistMs.set(dedupKey, now)
      if (this.resolveAllowedLastPersistMs.size > MAX_RESOLVE_DEDUP_ENTRIES) {
        for (const [k, ts] of this.resolveAllowedLastPersistMs) {
          if (now - ts >= IDENTITY_RESOLVE_ALLOWED_DEDUP_WINDOW_MS) {
            this.resolveAllowedLastPersistMs.delete(k)
          }
          if (this.resolveAllowedLastPersistMs.size <= MAX_RESOLVE_DEDUP_ENTRIES) break
        }
        while (this.resolveAllowedLastPersistMs.size > MAX_RESOLVE_DEDUP_ENTRIES) {
          const oldest = this.resolveAllowedLastPersistMs.keys().next().value
          if (oldest === undefined) break
          this.resolveAllowedLastPersistMs.delete(oldest)
        }
      }
    }

    const res = this.db
      .prepare(
        `INSERT INTO identity_audit_events
           (id, union_id, member_slug, tool_name, action, outcome, reason, session_id, bot_id, chat_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.unionId ?? null,
        input.memberSlug ?? null,
        input.toolName,
        input.action,
        input.outcome,
        input.reason ?? null,
        input.sessionId ?? null,
        input.botId ?? null,
        input.chatId ?? null,
        now,
      )
    const seq = Number(res.lastInsertRowid ?? 0)
    this.auditWriteCount += 1
    if (this.auditWriteCount % AUDIT_PRUNE_CHECK_EVERY === 0) {
      this.pruneAuditEvents()
    }
    return {
      seq,
      id,
      ...(input.unionId ? { unionId: input.unionId } : {}),
      ...(input.memberSlug ? { memberSlug: input.memberSlug } : {}),
      toolName: input.toolName,
      action: input.action,
      outcome: input.outcome,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      createdAtMs: now,
    }
  }

  /** O(log N) B-tree pruning via `MAX(seq)` — avoids `COUNT(*)` full scans. */
  pruneAuditEvents(maxRows = MAX_IDENTITY_AUDIT_EVENTS): void {
    const row = this.db
      .prepare('SELECT MAX(seq) AS max_seq FROM identity_audit_events')
      .get() as { max_seq?: number | null } | undefined
    const maxSeq = typeof row?.max_seq === 'number' ? row.max_seq : 0
    const cutoff = maxSeq - maxRows
    if (cutoff > 0) {
      this.db.prepare('DELETE FROM identity_audit_events WHERE seq <= ?').run(cutoff)
    }
  }

  listAuditEvents(options?: ListIdentityAuditOptions): IdentityAuditEventRecord[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (options?.unionId?.trim()) {
      clauses.push('union_id = ?')
      params.push(options.unionId.trim())
    }
    if (options?.toolName?.trim()) {
      clauses.push('tool_name = ?')
      params.push(options.toolName.trim())
    }
    if (options?.outcome) {
      clauses.push('outcome = ?')
      params.push(options.outcome)
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)))
    const rows = this.db
      .prepare(
        `SELECT * FROM identity_audit_events ${whereSql} ORDER BY seq DESC LIMIT ?`,
      )
      .all(...(params as never[]), limit as never) as unknown as AuditRow[]
    return rows.map(rowToAudit)
  }
}
