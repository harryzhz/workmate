import {
  CollabTeamConfigSchema,
  CollabTeamGroupBindingSchema,
  type CollabTeamConfig,
  type CollabTeamGroupBinding,
} from '@workmate/channel-lark'
import type { BridgeDatabase } from './database.js'

interface TeamsCache {
  readonly list: CollabTeamConfig[]
  readonly byId: Map<string, CollabTeamConfig>
}

interface BindingsCache {
  readonly list: CollabTeamGroupBinding[]
  readonly byChatId: Map<string, CollabTeamGroupBinding>
  readonly byTeamId: Map<string, CollabTeamGroupBinding[]>
}

export interface RemoveBotReferencesResult {
  readonly updatedTeamIds: readonly string[]
  readonly updatedChatIds: readonly string[]
}

/**
 * SQLite repository for persistent collaboration teams (`collab_teams`) and
 * per-chat bindings (`collab_team_group_bindings`, 1 chat -> at most 1 team).
 * Maintains write-invalidated read caches for zero-SQL hot-path lookups.
 */
export class CollabTeamRepo {
  private teamsCache: TeamsCache | null = null
  private bindingsCache: BindingsCache | null = null

  constructor(
    private readonly db: BridgeDatabase,
    private readonly onMutate?: () => void,
  ) {}

  private loadTeamsCache(): TeamsCache {
    if (this.teamsCache) return this.teamsCache
    const rows = this.db
      .prepare('SELECT config_json FROM collab_teams ORDER BY created_at_ms ASC, rowid ASC')
      .all() as Array<{ config_json: string }>
    const list: CollabTeamConfig[] = []
    const byId = new Map<string, CollabTeamConfig>()
    for (const row of rows) {
      try {
        const parsed = CollabTeamConfigSchema.safeParse(JSON.parse(row.config_json))
        if (parsed.success) {
          list.push(parsed.data)
          byId.set(parsed.data.id, parsed.data)
        }
      } catch {
        // Defensively skip corrupt JSON row without blocking other teams.
      }
    }
    this.teamsCache = { list, byId }
    return this.teamsCache
  }

  private loadBindingsCache(): BindingsCache {
    if (this.bindingsCache) return this.bindingsCache
    const rows = this.db
      .prepare('SELECT config_json FROM collab_team_group_bindings ORDER BY created_at_ms ASC, rowid ASC')
      .all() as Array<{ config_json: string }>
    const list: CollabTeamGroupBinding[] = []
    const byChatId = new Map<string, CollabTeamGroupBinding>()
    const byTeamId = new Map<string, CollabTeamGroupBinding[]>()
    for (const row of rows) {
      try {
        const parsed = CollabTeamGroupBindingSchema.safeParse(JSON.parse(row.config_json))
        if (parsed.success) {
          list.push(parsed.data)
          byChatId.set(parsed.data.chatId, parsed.data)
          const teamList = byTeamId.get(parsed.data.teamId) ?? []
          teamList.push(parsed.data)
          byTeamId.set(parsed.data.teamId, teamList)
        }
      } catch {
        // Defensively skip corrupt JSON row without blocking other bindings.
      }
    }
    this.bindingsCache = { list, byChatId, byTeamId }
    return this.bindingsCache
  }

  listTeams(): CollabTeamConfig[] {
    return this.loadTeamsCache().list.map((t) => structuredClone(t))
  }

  getTeam(teamId: string): CollabTeamConfig | undefined {
    const found = this.loadTeamsCache().byId.get(teamId.trim())
    return found ? structuredClone(found) : undefined
  }

  listTeamsForBot(botId: string): CollabTeamConfig[] {
    const cleanId = botId.trim()
    if (!cleanId) return []
    return this.loadTeamsCache()
      .list.filter((t) => t.members.some((m) => m.botId === cleanId))
      .map((t) => structuredClone(t))
  }

  upsertTeam(raw: unknown): CollabTeamConfig {
    const candidate = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
    const existing =
      typeof candidate.id === 'string' && candidate.id.trim()
        ? this.loadTeamsCache().byId.get(candidate.id.trim())
        : undefined
    const now = Date.now()
    const createdAtMs =
      existing?.createdAtMs ??
      (typeof candidate.createdAtMs === 'number' && candidate.createdAtMs > 0
        ? candidate.createdAtMs
        : now)
    const parsed = CollabTeamConfigSchema.parse({
      ...candidate,
      createdAtMs,
      updatedAtMs: now,
    })

    this.db
      .prepare(
        `INSERT INTO collab_teams (id, name, config_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           config_json = excluded.config_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        parsed.id,
        parsed.name,
        JSON.stringify(parsed),
        parsed.createdAtMs,
        parsed.updatedAtMs,
      )

    this.teamsCache = null
    this.onMutate?.()
    return structuredClone(parsed)
  }

  deleteTeam(teamId: string): boolean {
    const cleanId = teamId.trim()
    if (!cleanId) return false
    const deleted = this.db.transaction(() => {
      this.db.prepare('DELETE FROM collab_team_group_bindings WHERE team_id = ?').run(cleanId)
      const res = this.db.prepare('DELETE FROM collab_teams WHERE id = ?').run(cleanId)
      return Number(res.changes) > 0
    })
    if (deleted) {
      this.teamsCache = null
      this.bindingsCache = null
      this.onMutate?.()
    }
    return deleted
  }

  listBindings(): CollabTeamGroupBinding[] {
    return this.loadBindingsCache().list.map((b) => structuredClone(b))
  }

  getBindingByChatId(chatId: string): CollabTeamGroupBinding | undefined {
    const found = this.loadBindingsCache().byChatId.get(chatId.trim())
    return found ? structuredClone(found) : undefined
  }

  listBindingsByTeamId(teamId: string): CollabTeamGroupBinding[] {
    const list = this.loadBindingsCache().byTeamId.get(teamId.trim()) ?? []
    return list.map((b) => structuredClone(b))
  }

  upsertBinding(raw: unknown): CollabTeamGroupBinding {
    const candidate = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
    const existing =
      typeof candidate.chatId === 'string' && candidate.chatId.trim()
        ? this.loadBindingsCache().byChatId.get(candidate.chatId.trim())
        : undefined
    const now = Date.now()
    const createdAtMs =
      existing?.createdAtMs ??
      (typeof candidate.createdAtMs === 'number' && candidate.createdAtMs > 0
        ? candidate.createdAtMs
        : now)
    const parsed = CollabTeamGroupBindingSchema.parse({
      ...candidate,
      createdAtMs,
      updatedAtMs: now,
    })

    this.db
      .prepare(
        `INSERT INTO collab_team_group_bindings (chat_id, team_id, enabled, config_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           team_id = excluded.team_id,
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        parsed.chatId,
        parsed.teamId,
        parsed.enabled ? 1 : 0,
        JSON.stringify(parsed),
        parsed.createdAtMs,
        parsed.updatedAtMs,
      )

    this.bindingsCache = null
    this.onMutate?.()
    return structuredClone(parsed)
  }

  deleteBinding(chatId: string): boolean {
    const cleanChatId = chatId.trim()
    if (!cleanChatId) return false
    const res = this.db
      .prepare('DELETE FROM collab_team_group_bindings WHERE chat_id = ?')
      .run(cleanChatId)
    const existed = Number(res.changes) > 0
    if (existed) {
      this.bindingsCache = null
      this.onMutate?.()
    }
    return existed
  }

  /**
   * Cascades a bot deletion cleanly across all teams and group bindings:
   * - Removes member slots referencing `botId` from every team without ever
   *   deleting the team entity itself (teams left with < 2 members stay persisted
   *   and auto-pause collaboration until replenished).
   * - Reassigns `coordinatorMemberId` to the first remaining member (or `''`).
   * - Cleans corresponding keys from `memberOverrides`, `resolvedPeerOpenIds`,
   *   and `binding.coordinatorMemberId` on affected bindings.
   */
  removeBotReferences(botId: string): RemoveBotReferencesResult {
    const cleanBotId = botId.trim()
    if (!cleanBotId) return { updatedTeamIds: [], updatedChatIds: [] }

    const updatedTeamIds: string[] = []
    const updatedChatIds: string[] = []
    const removedMemberIdsByTeam = new Map<string, Set<string>>()
    const now = Date.now()

    this.db.transaction(() => {
      const teams = this.loadTeamsCache().list
      const updateTeamStmt = this.db.prepare(
        'UPDATE collab_teams SET name = ?, config_json = ?, updated_at_ms = ? WHERE id = ?',
      )
      for (const team of teams) {
        const removedIds = new Set(
          team.members.filter((m) => m.botId === cleanBotId).map((m) => m.memberId),
        )
        if (removedIds.size === 0) continue
        removedMemberIdsByTeam.set(team.id, removedIds)

        const remainingMembers = team.members.filter((m) => m.botId !== cleanBotId)
        const nextCoordinator = removedIds.has(team.coordinatorMemberId)
          ? (remainingMembers[0]?.memberId ?? '')
          : team.coordinatorMemberId

        const updatedTeam: CollabTeamConfig = {
          ...team,
          members: remainingMembers,
          coordinatorMemberId: nextCoordinator,
          updatedAtMs: now,
        }
        updateTeamStmt.run(updatedTeam.name, JSON.stringify(updatedTeam), now, updatedTeam.id)
        updatedTeamIds.push(team.id)
      }

      const bindings = this.loadBindingsCache().list
      const updateBindingStmt = this.db.prepare(
        'UPDATE collab_team_group_bindings SET enabled = ?, config_json = ?, updated_at_ms = ? WHERE chat_id = ?',
      )
      for (const binding of bindings) {
        const removedMemberIds = removedMemberIdsByTeam.get(binding.teamId)
        let dirty = false

        const nextMemberOverrides: Record<string, CollabTeamGroupBinding['memberOverrides'][string]> = {}
        for (const [mid, ov] of Object.entries(binding.memberOverrides)) {
          if (removedMemberIds?.has(mid)) {
            dirty = true
            continue
          }
          nextMemberOverrides[mid] = ov
        }

        let nextCoordinator = binding.coordinatorMemberId
        if (nextCoordinator && removedMemberIds?.has(nextCoordinator)) {
          nextCoordinator = ''
          dirty = true
        }

        const nextResolved: Record<string, Record<string, string>> = {}
        for (const [viewerId, targets] of Object.entries(binding.resolvedPeerOpenIds)) {
          if (viewerId === cleanBotId) {
            dirty = true
            continue
          }
          const filteredTargets: Record<string, string> = {}
          for (const [targetId, oid] of Object.entries(targets)) {
            if (targetId === cleanBotId) {
              dirty = true
              continue
            }
            filteredTargets[targetId] = oid
          }
          if (Object.keys(filteredTargets).length > 0) {
            nextResolved[viewerId] = filteredTargets
          }
        }

        const nextExternalPeers = binding.externalPeers.filter((p) => {
          if (p.localBotId === cleanBotId) {
            dirty = true
            return false
          }
          return true
        })

        if (!dirty) continue

        const updatedBinding: CollabTeamGroupBinding = {
          ...binding,
          coordinatorMemberId: nextCoordinator,
          memberOverrides: nextMemberOverrides,
          resolvedPeerOpenIds: nextResolved,
          externalPeers: nextExternalPeers,
          updatedAtMs: now,
        }
        updateBindingStmt.run(
          updatedBinding.enabled ? 1 : 0,
          JSON.stringify(updatedBinding),
          now,
          updatedBinding.chatId,
        )
        updatedChatIds.push(binding.chatId)
      }
    })

    if (updatedTeamIds.length > 0) this.teamsCache = null
    if (updatedChatIds.length > 0) this.bindingsCache = null
    if (updatedTeamIds.length > 0 || updatedChatIds.length > 0) {
      this.onMutate?.()
    }
    return { updatedTeamIds, updatedChatIds }
  }
}
