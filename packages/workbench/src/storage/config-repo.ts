import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_LISTENER_TEMPLATES,
  DEFAULT_NEW_GROUP_CONVERSATION_CONFIG,
  LarkBotConfigSchema,
  LarkGroupConfigSchema,
  ListenerTemplateSchema,
  buildGroupKey,
  resolveEffectiveTopicChatTabEnabled,
  type DiscoveredLarkChat,
  type LarkBotConfig,
  type LarkGroupConfig,
  type ListenerTemplate,
} from '@workmate/channel-lark'
import {
  normalizeRuntimeConcurrencyKey,
  parseRuntimeConcurrencyLimit,
  sanitizeRuntimeConcurrencyLimits,
} from '../runtime-concurrency.js'
import type {
  LarkScheduleBinding,
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
} from '../types.js'
import {
  CONFIG_SNAPSHOT_FILENAME,
  tightenFileMode,
  type BridgeDatabase,
} from './database.js'
import { deleteClearedBoard, hasMaintainedTab, TAB_MAINTAINER_REQUIRED } from './topic-board-repo.js'

const SNAPSHOT_DEBOUNCE_MS = 500
const RUNTIME_CONCURRENCY_LIMITS_META_KEY = 'runtime_concurrency_limits_json'

const BOT_NAME_PRIMARY_COLLATOR = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base',
})
const BOT_NAME_EXACT_COLLATOR = new Intl.Collator('zh-CN', {
  numeric: true,
})
const BOT_ID_COLLATOR = new Intl.Collator('en')

export interface BotNameSortable {
  readonly name?: string | null
  readonly id?: string | null
  readonly botId?: string | null
}

/**
 * Single source of truth for sorting bots by display name:
 * 1. `zh-CN` natural collation (pinyin for Chinese, case-insensitive, natural numeric order);
 * 2. Exact `zh-CN` natural tie-breaker (distinguishes case / width differences deterministically);
 * 3. Lexicographical `id` / `botId` fallback for identical names.
 */
export function compareBotsByName(a: BotNameSortable, b: BotNameSortable): number {
  const aName = (a.name ?? '').trim()
  const bName = (b.name ?? '').trim()
  const primary = BOT_NAME_PRIMARY_COLLATOR.compare(aName, bName)
  if (primary !== 0) return primary
  const exact = BOT_NAME_EXACT_COLLATOR.compare(aName, bName)
  if (exact !== 0) return exact
  const aId = a.id?.trim() || a.botId?.trim() || ''
  const bId = b.id?.trim() || b.botId?.trim() || ''
  return BOT_ID_COLLATOR.compare(aId, bId) || (aId < bId ? -1 : aId > bId ? 1 : 0)
}

export function normalizeScheduleTarget(raw: unknown): LarkScheduleTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const botId = typeof rec.botId === 'string' ? rec.botId.trim() : ''
  const chatId = typeof rec.chatId === 'string' ? rec.chatId.trim() : ''
  if (!botId || !chatId) return undefined
  const chatType =
    rec.chatType === 'p2p' || rec.chatType === 'group' ? rec.chatType : undefined
  const rawChatName = typeof rec.chatName === 'string' ? rec.chatName.trim() : ''
  const chatName = rawChatName && rawChatName !== chatId ? rawChatName : undefined
  const userOpenId = typeof rec.userOpenId === 'string' ? rec.userOpenId.trim() || undefined : undefined
  const rawUserName = typeof rec.userName === 'string' ? rec.userName.trim() : ''
  const userName = rawUserName && rawUserName !== userOpenId ? rawUserName : undefined
  return {
    botId,
    chatId,
    ...(chatType ? { chatType } : {}),
    ...(chatName ? { chatName } : {}),
    ...(userOpenId ? { userOpenId } : {}),
    ...(userName ? { userName } : {}),
  }
}

export function parseScheduleBinding(raw: unknown): LarkScheduleBinding {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid schedule binding payload')
  }
  const obj = raw as Record<string, unknown>
  const scheduleId = typeof obj.scheduleId === 'string' ? obj.scheduleId.trim() : ''
  if (!scheduleId) throw new Error('scheduleId is required')
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true
  const rawTargets = Array.isArray(obj.targets) ? obj.targets : []
  const targets: LarkScheduleTarget[] = []
  for (const item of rawTargets) {
    const normalized = normalizeScheduleTarget(item)
    if (!normalized) continue
    if (!targets.some((t) => t.botId === normalized.botId && t.chatId === normalized.chatId)) {
      targets.push(normalized)
    }
  }
  const deliveryMode: LarkScheduleDeliveryMode =
    obj.deliveryMode === 'thread' ? 'thread' : 'chat'
  const notifyOn: LarkScheduleNotifyOn =
    obj.notifyOn === 'always' || obj.notifyOn === 'error_only' ? obj.notifyOn : 'non_empty'
  const sendIntermediateMessages = obj.sendIntermediateMessages === true
  const skipNonWorkdays = obj.skipNonWorkdays === true
  const createdByUnionId =
    typeof obj.createdByUnionId === 'string' && obj.createdByUnionId.trim()
      ? obj.createdByUnionId.trim()
      : undefined
  const createdByName =
    typeof obj.createdByName === 'string' && obj.createdByName.trim()
      ? obj.createdByName.trim()
      : undefined
  const runAsUnionId =
    typeof obj.runAsUnionId === 'string' && obj.runAsUnionId.trim()
      ? obj.runAsUnionId.trim()
      : undefined
  const delegateCreatorIdentity = obj.delegateCreatorIdentity === true
  return {
    scheduleId,
    enabled,
    targets,
    deliveryMode,
    notifyOn,
    sendIntermediateMessages,
    ...(skipNonWorkdays ? { skipNonWorkdays: true } : {}),
    ...(createdByUnionId ? { createdByUnionId } : {}),
    ...(createdByName ? { createdByName } : {}),
    ...(runAsUnionId ? { runAsUnionId } : {}),
    ...(delegateCreatorIdentity ? { delegateCreatorIdentity: true } : {}),
  }
}

export interface ConfigRepoCollabTeamHooks {
  readonly removeBotReferences: (botId: string) => void
  readonly listTeams: () => readonly unknown[]
  readonly listBindings: () => readonly unknown[]
}

export class TabDeletionConflict extends Error {
  constructor(message = '正在移除群标签页，未保存冲突的配置，请稍后重试') {
    super(message)
  }
}

function tabEnabled(bot?: LarkBotConfig, group?: LarkGroupConfig): boolean {
  return Boolean(bot?.enabled && group?.enabled && resolveEffectiveTopicChatTabEnabled(bot, group))
}

export class ConfigRepo {
  private readonly deletingTabs = new Set<string>()
  private readonly discoveredChats = new Map<string, DiscoveredLarkChat>()
  private readonly syncedChatBotIds = new Set<string>()
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null
  private snapshotDirty = false
  private viewerSecretCache: string | null = null
  private runtimeConcurrencyLimitsCache: Record<string, number> | null = null
  private botsCache: { list: LarkBotConfig[]; byId: Map<string, LarkBotConfig> } | null = null
  private groupsCache: { list: LarkGroupConfig[]; byKey: Map<string, LarkGroupConfig> } | null = null
  private listenerTemplatesCache: ListenerTemplate[] | null = null
  private collabTeamHooks?: ConfigRepoCollabTeamHooks

  constructor(
    private readonly db: BridgeDatabase,
    private readonly dataDir: string,
  ) {}

  attachCollabTeamHooks(hooks: ConfigRepoCollabTeamHooks): void {
    this.collabTeamHooks = hooks
  }

  private loadBotsCache(): { list: LarkBotConfig[]; byId: Map<string, LarkBotConfig> } {
    if (this.botsCache) return this.botsCache
    const rows = this.db
      .prepare('SELECT config_json FROM bots ORDER BY rowid ASC')
      .all() as Array<{ config_json: string }>
    const list: LarkBotConfig[] = []
    const byId = new Map<string, LarkBotConfig>()
    for (const row of rows) {
      try {
        const parsed = LarkBotConfigSchema.safeParse(JSON.parse(row.config_json))
        if (parsed.success) {
          list.push(parsed.data)
          byId.set(parsed.data.id, parsed.data)
        }
      } catch {
        // Skip corrupt row defensively.
      }
    }
    list.sort(compareBotsByName)
    this.botsCache = { list, byId }
    return this.botsCache
  }

  private loadGroupsCache(): { list: LarkGroupConfig[]; byKey: Map<string, LarkGroupConfig> } {
    if (this.groupsCache) return this.groupsCache
    const rows = this.db
      .prepare('SELECT config_json FROM groups ORDER BY rowid ASC')
      .all() as Array<{ config_json: string }>
    const list: LarkGroupConfig[] = []
    const byKey = new Map<string, LarkGroupConfig>()
    for (const row of rows) {
      try {
        const parsed = LarkGroupConfigSchema.safeParse(JSON.parse(row.config_json))
        if (parsed.success) {
          list.push(parsed.data)
          byKey.set(parsed.data.key, parsed.data)
        }
      } catch {
        // Skip corrupt row.
      }
    }
    this.groupsCache = { list, byKey }
    return this.groupsCache
  }

  getViewerTicketSecret(): string {
    if (this.viewerSecretCache) return this.viewerSecretCache
    const existing = this.db.getMeta('viewer_ticket_secret')?.trim()
    if (existing && existing.length >= 32) {
      this.viewerSecretCache = existing
      return existing
    }
    const next = randomBytes(32).toString('hex')
    this.db.setMeta('viewer_ticket_secret', next)
    this.viewerSecretCache = next
    this.scheduleConfigSnapshot()
    return next
  }

  rotateViewerTicketSecret(): string {
    const next = randomBytes(32).toString('hex')
    this.db.setMeta('viewer_ticket_secret', next)
    this.viewerSecretCache = next
    this.scheduleConfigSnapshot()
    return next
  }

  listBots(): LarkBotConfig[] {
    return [...this.loadBotsCache().list]
  }

  getBot(id: string): LarkBotConfig | undefined {
    return this.loadBotsCache().byId.get(id)
  }

  // Listing can still observe a new successor. Once DELETE is issued, all config
  // writers must reject a new effective binding until its receipt is processed.
  reserveTabDeletion(chatId: string): () => void {
    if (this.deletingTabs.has(chatId)) throw new TabDeletionConflict()
    this.deletingTabs.add(chatId)
    return () => { this.deletingTabs.delete(chatId) }
  }

  upsertBot(
    raw: unknown,
    options: { readonly preserveUninitializedAdmins?: boolean } = {},
  ): LarkBotConfig {
    const candidate = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
    const existing = typeof candidate.id === 'string' ? this.getBot(candidate.id) : undefined
    if (existing && (!candidate.larkAppSecret || String(candidate.larkAppSecret).trim() === '')) {
      candidate.larkAppSecret = existing.larkAppSecret
    }
    if (existing && !candidate.avatarUrl && existing.avatarUrl) {
      candidate.avatarUrl = existing.avatarUrl
    }
    const hasExplicitAdminUsers =
      Object.prototype.hasOwnProperty.call(candidate, 'adminUsers') ||
      Object.prototype.hasOwnProperty.call(candidate, 'adminUserProfiles')
    if (existing?.adminUsersInitialized === true && candidate.adminUsersInitialized === undefined) {
      candidate.adminUsersInitialized = true
    }
    const parsed = LarkBotConfigSchema.parse(candidate)
    const allowedSet = new Set(parsed.allowedUsers)
    const syncedAllowed = parsed.allowedUserProfiles.filter((p) => allowedSet.has(p.openId))
    const adminSet = new Set(parsed.adminUsers)
    const syncedAdmins = parsed.adminUserProfiles.filter((p) => adminSet.has(p.openId))
    const markAdminsInitialized =
      parsed.adminUsersInitialized === true ||
      parsed.adminUsers.length > 0 ||
      Boolean(
        existing &&
          !options.preserveUninitializedAdmins &&
          hasExplicitAdminUsers,
      )
    const needsProfileSync =
      syncedAllowed.length !== parsed.allowedUserProfiles.length ||
      syncedAdmins.length !== parsed.adminUserProfiles.length
    const needsInitFlag = markAdminsInitialized && parsed.adminUsersInitialized !== true
    const finalBot: LarkBotConfig =
      !needsProfileSync && !needsInitFlag
        ? parsed
        : {
            ...parsed,
            ...(needsProfileSync
              ? {
                  allowedUserProfiles: syncedAllowed,
                  adminUserProfiles: syncedAdmins,
                }
              : {}),
            ...(needsInitFlag ? { adminUsersInitialized: true } : {}),
          }

    for (const chatId of this.deletingTabs) {
      const group = this.getGroup(finalBot.id, chatId)
      if (!tabEnabled(existing, group) && tabEnabled(finalBot, group)) throw new TabDeletionConflict()
    }
    this.db
      .prepare(
        `INSERT INTO bots (id, name, lark_app_id, enabled, config_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           lark_app_id = excluded.lark_app_id,
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        finalBot.id,
        finalBot.name,
        finalBot.larkAppId,
        finalBot.enabled ? 1 : 0,
        JSON.stringify(finalBot),
        Date.now(),
      )
    this.botsCache = null
    if (existing && existing.larkAppId !== finalBot.larkAppId) {
      this.clearDiscoveredChats(finalBot.id)
    }
    this.scheduleConfigSnapshot()
    return finalBot
  }

  updateBotProfile(
    botId: string,
    patch: { readonly avatarUrl?: string; readonly description?: string },
    options: { readonly preserveNonEmptyDescription?: boolean } = {},
  ): void {
    const existing = this.getBot(botId)
    if (!existing) return
    const nextAvatar =
      patch.avatarUrl && patch.avatarUrl.trim() ? patch.avatarUrl.trim() : existing.avatarUrl
    const canUpdateDesc =
      patch.description !== undefined &&
      patch.description.trim().length > 0 &&
      (!options.preserveNonEmptyDescription || !existing.description.trim())
    const nextDescription = canUpdateDesc ? patch.description!.trim() : existing.description
    if (nextAvatar === existing.avatarUrl && nextDescription === existing.description) return
    const updated: LarkBotConfig = {
      ...existing,
      avatarUrl: nextAvatar,
      description: nextDescription,
    }
    this.db
      .prepare('UPDATE bots SET config_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(updated), Date.now(), botId)
    this.botsCache = null
    this.scheduleConfigSnapshot()
  }

  private findRemainingGroupBot(chatId: string): string | undefined {
    const row = this.db.prepare(
      `SELECT g.bot_id FROM groups g JOIN bots b ON b.id = g.bot_id
       WHERE g.chat_id = ? ORDER BY b.enabled DESC, g.enabled DESC, g.bot_id ASC LIMIT 1`,
    ).get(chatId) as { bot_id: string } | undefined
    return row?.bot_id
  }

  private handoffBoard(chatId: string, botId: string, nextBotId: string): void {
    this.db.prepare(
      'UPDATE chat_topic_boards SET bot_id = ? WHERE chat_id = ? AND bot_id = ?',
    ).run(nextBotId, chatId, botId)
  }

  deleteBot(id: string): boolean {
    const deleted = this.db.transaction(() => {
      if (hasMaintainedTab(this.db, id)) throw new TabDeletionConflict(TAB_MAINTAINER_REQUIRED)
      const res = this.db.prepare('DELETE FROM bots WHERE id = ?').run(id)
      if (Number(res.changes) === 0) return false
      this.db.prepare('DELETE FROM groups WHERE bot_id = ?').run(id)
      // binding_aliases rows cascade automatically via FK ON DELETE CASCADE.
      this.db.prepare('DELETE FROM session_bindings WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM managed_sessions WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM triage_sessions WHERE bot_id = ?').run(id)
      this.db
        .prepare('DELETE FROM triage_context_scopes WHERE scope_key LIKE ?')
        .run(`chat:${id}:%`)
      this.db.prepare('DELETE FROM bot_metrics WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM group_traffic WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM dream_states WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM dream_sessions WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM dream_session_watermarks WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM reminders WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM pending_turns WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM memory_entries_fts WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM memory_entries WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM telemetry_sender_profiles WHERE bot_id = ?').run(id)

      // Hand off or clean up group topic ledgers & boards owned by the deleted bot.
      const affectedTopicChats = this.db
        .prepare(
          `SELECT DISTINCT chat_id FROM chat_topics WHERE owner_bot_id = ?
           UNION
           SELECT DISTINCT chat_id FROM chat_topic_boards WHERE bot_id = ?`,
        )
        .all(id, id) as Array<{ chat_id: string }>
      const handoffTopicsStmt = this.db.prepare(
        'UPDATE chat_topics SET owner_bot_id = ? WHERE chat_id = ? AND owner_bot_id = ?',
      )
      const deleteTopicsByChatStmt = this.db.prepare('DELETE FROM chat_topics WHERE chat_id = ?')
      for (const row of affectedTopicChats) {
        const chatId = row.chat_id?.trim()
        if (!chatId) continue
        const nextBotId = this.findRemainingGroupBot(chatId)
        if (nextBotId) {
          handoffTopicsStmt.run(nextBotId, chatId, id)
          this.handoffBoard(chatId, id, nextBotId)
        } else {
          deleteTopicsByChatStmt.run(chatId)
          deleteClearedBoard(this.db, chatId)
        }
      }

      const schedRows = this.db
        .prepare('SELECT schedule_id, enabled, targets_json FROM schedule_bindings')
        .all() as Array<{ schedule_id: string; enabled: number; targets_json: string }>
      const updateSchedStmt = this.db.prepare(
        'UPDATE schedule_bindings SET targets_json = ?, enabled = ?, updated_at_ms = ? WHERE schedule_id = ?',
      )
      const nowMs = Date.now()
      for (const row of schedRows) {
        try {
          const parsedTargets = JSON.parse(row.targets_json) as Array<{
            botId?: string
            chatId?: string
          }>
          if (!Array.isArray(parsedTargets)) continue
          const filtered = parsedTargets.filter((t) => t?.botId !== id)
          if (filtered.length === parsedTargets.length) continue
          const nextEnabled = filtered.length > 0 ? Number(row.enabled) : 0
          updateSchedStmt.run(JSON.stringify(filtered), nextEnabled, nowMs, row.schedule_id)
        } catch {
          // Ignore malformed row.
        }
      }
      this.collabTeamHooks?.removeBotReferences(id)
      return true
    })
    if (deleted) {
      this.botsCache = null
      this.groupsCache = null
      this.clearDiscoveredChats(id)
      this.scheduleConfigSnapshot()
    }
    return deleted
  }

  listListenerTemplates(): ListenerTemplate[] {
    if (this.listenerTemplatesCache) return [...this.listenerTemplatesCache]
    const rows = this.db
      .prepare('SELECT key, config_json FROM listener_templates')
      .all() as Array<{ key: string; config_json: string }>
    const stored = new Map<string, ListenerTemplate>()
    for (const row of rows) {
      try {
        const parsed = ListenerTemplateSchema.safeParse(JSON.parse(row.config_json))
        if (parsed.success) stored.set(parsed.data.key, parsed.data)
      } catch {
        // Fallback to default template.
      }
    }
    this.listenerTemplatesCache = DEFAULT_LISTENER_TEMPLATES.map(
      (base) => stored.get(base.key) ?? structuredClone(base),
    )
    return [...this.listenerTemplatesCache]
  }

  resetListenerTemplates(): ListenerTemplate[] {
    const now = Date.now()
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM listener_templates').run()
      const stmt = this.db.prepare(
        'INSERT INTO listener_templates (key, config_json, updated_at_ms) VALUES (?, ?, ?)',
      )
      for (const tpl of DEFAULT_LISTENER_TEMPLATES) {
        stmt.run(tpl.key, JSON.stringify(tpl), now)
      }
    })
    this.listenerTemplatesCache = null
    this.scheduleConfigSnapshot()
    return this.listListenerTemplates()
  }

  listGroups(botId?: string): LarkGroupConfig[] {
    const { list } = this.loadGroupsCache()
    return botId ? list.filter((g) => g.botId === botId) : [...list]
  }

  getGroup(botId: string, chatId: string): LarkGroupConfig | undefined {
    return this.getGroupByKey(buildGroupKey(botId, chatId))
  }

  getGroupByKey(key: string): LarkGroupConfig | undefined {
    return this.loadGroupsCache().byKey.get(key)
  }

  upsertGroup(raw: unknown, preventTabEnable = false): LarkGroupConfig {
    const candidate = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
    const botId = String(candidate.botId ?? '')
    const chatId = String(candidate.chatId ?? '')
    const key = buildGroupKey(botId, chatId)
    const discovered = this.discoveredChats.get(key)
    const existing = this.getGroupByKey(key)

    const merged: Record<string, unknown> = {
      ...(existing ?? DEFAULT_NEW_GROUP_CONVERSATION_CONFIG),
      ...candidate,
      key,
      botId,
      chatId,
      chatName:
        (typeof candidate.chatName === 'string' && candidate.chatName.trim()) ||
        existing?.chatName ||
        discovered?.name ||
        '',
      description:
        (typeof candidate.description === 'string' && candidate.description.trim()) ||
        existing?.description ||
        discovered?.description ||
        '',
    }
    if (
      'idleCloseMinutes' in candidate &&
      (candidate.idleCloseMinutes === null || candidate.idleCloseMinutes === undefined)
    ) {
      delete merged.idleCloseMinutes
    }
    const parsed = LarkGroupConfigSchema.parse(merged)
    if (preventTabEnable || this.deletingTabs.has(chatId)) {
      const bot = this.getBot(botId)
      if (!tabEnabled(bot, existing) && tabEnabled(bot, parsed)) throw new TabDeletionConflict()
    }
    const now = Date.now()

    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO groups (key, bot_id, chat_id, chat_name, enabled, listener_enabled, config_json, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             bot_id = excluded.bot_id,
             chat_id = excluded.chat_id,
             chat_name = excluded.chat_name,
             enabled = excluded.enabled,
             listener_enabled = excluded.listener_enabled,
             config_json = excluded.config_json,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          parsed.key,
          parsed.botId,
          parsed.chatId,
          parsed.chatName,
          parsed.enabled ? 1 : 0,
          parsed.listener.enabled ? 1 : 0,
          JSON.stringify(parsed),
          now,
        )

      const tplKey = parsed.listener.templateKey.trim()
      const nextPrompt = parsed.listener.prompt.trim()
      if (tplKey && nextPrompt) {
        const baseTpl = this.listListenerTemplates().find((t) => t.key === tplKey)
        if (baseTpl && baseTpl.prompt !== nextPrompt) {
          const updatedTpl: ListenerTemplate = { ...baseTpl, prompt: nextPrompt }
          this.db
            .prepare(
              `INSERT INTO listener_templates (key, config_json, updated_at_ms)
               VALUES (?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET config_json = excluded.config_json, updated_at_ms = excluded.updated_at_ms`,
            )
            .run(tplKey, JSON.stringify(updatedTpl), now)
          this.listenerTemplatesCache = null
        }
      }
    })

    this.groupsCache = null
    this.scheduleConfigSnapshot()
    return parsed
  }

  // The slash command closes this chat's shared board. Update every current
  // binding atomically, including inherited settings, without touching templates.
  disableChatTopicBoard(chatId: string): void {
    const result = this.db.prepare(
      `UPDATE groups
       SET config_json = json_set(config_json, '$.topicBoardEnabled', 'off'), updated_at_ms = ?
       WHERE chat_id = ? AND json_extract(config_json, '$.topicBoardEnabled') IS NOT 'off'`,
    ).run(Date.now(), chatId)
    if (!Number(result.changes)) return
    this.groupsCache = null
    this.scheduleConfigSnapshot()
  }

  deleteGroup(botId: string, chatId: string): boolean {
    const existed = this.db.transaction(() => {
      if (hasMaintainedTab(this.db, botId, chatId)) throw new TabDeletionConflict(TAB_MAINTAINER_REQUIRED)
      const res = this.db.prepare('DELETE FROM groups WHERE key = ?').run(buildGroupKey(botId, chatId))
      if (!Number(res.changes)) return false
      const nextBotId = this.findRemainingGroupBot(chatId)
      if (nextBotId) {
        this.handoffBoard(chatId, botId, nextBotId)
      } else {
        deleteClearedBoard(this.db, chatId)
      }
      return true
    })
    if (existed) {
      this.groupsCache = null
      this.scheduleConfigSnapshot()
    }
    return existed
  }

  private clearDiscoveredChats(botId: string): void {
    this.syncedChatBotIds.delete(botId)
    for (const [key, chat] of this.discoveredChats) {
      if (chat.botId === botId) this.discoveredChats.delete(key)
    }
  }

  mergeDiscoveredChats(botId: string, chats: readonly DiscoveredLarkChat[]): void {
    const now = Date.now()
    let configMutated = false
    this.db.transaction(() => {
      for (const chat of chats) {
        const key = buildGroupKey(botId, chat.chatId)
        const existing = this.getGroupByKey(key)
        if (existing && chat.name && existing.chatName !== chat.name) {
          const updated: LarkGroupConfig = {
            ...existing,
            chatName: chat.name,
            description: existing.description || chat.description || '',
          }
          this.db
            .prepare(
              'UPDATE groups SET chat_name = ?, config_json = ?, updated_at_ms = ? WHERE key = ?',
            )
            .run(updated.chatName, JSON.stringify(updated), now, key)
          configMutated = true
        }
        if (chat.name) {
          this.db
            .prepare('UPDATE group_traffic SET chat_name = ? WHERE key = ? AND chat_name != ?')
            .run(chat.name, key, chat.name)
        }
      }
    })
    // Publish membership only after all associated database writes have committed.
    this.clearDiscoveredChats(botId)
    for (const chat of chats) this.discoveredChats.set(buildGroupKey(botId, chat.chatId), chat)
    this.syncedChatBotIds.add(botId)
    if (configMutated) {
      this.groupsCache = null
      this.scheduleConfigSnapshot()
    }
  }

  getDiscoveredChats(): ReadonlyMap<string, DiscoveredLarkChat> {
    return this.discoveredChats
  }

  hasSyncedChatsForBot(botId: string): boolean {
    return this.syncedChatBotIds.has(botId)
  }

  resolveChatName(botId: string, chatId: string): string | undefined {
    const key = buildGroupKey(botId, chatId)
    return this.getGroupByKey(key)?.chatName || this.discoveredChats.get(key)?.name
  }

  listScheduleBindings(): LarkScheduleBinding[] {
    const rows = this.db
      .prepare(
        `SELECT schedule_id, enabled, delivery_mode, notify_on, send_intermediate, skip_non_workdays, targets_json,
                created_by_union_id, created_by_name, run_as_union_id, delegate_creator_identity
           FROM schedule_bindings
          ORDER BY rowid ASC`,
      )
      .all() as Array<{
      schedule_id: string
      enabled: number
      delivery_mode: string
      notify_on: string
      send_intermediate: number
      skip_non_workdays: number
      targets_json: string
      created_by_union_id?: string | null
      created_by_name?: string | null
      run_as_union_id?: string | null
      delegate_creator_identity?: number | null
    }>
    return rows.map((row) => this.hydrateScheduleBinding(row))
  }

  getScheduleBinding(scheduleId: string): LarkScheduleBinding | undefined {
    const row = this.db
      .prepare(
        `SELECT schedule_id, enabled, delivery_mode, notify_on, send_intermediate, skip_non_workdays, targets_json,
                created_by_union_id, created_by_name, run_as_union_id, delegate_creator_identity
           FROM schedule_bindings
          WHERE schedule_id = ?`,
      )
      .get(scheduleId) as
      | {
          schedule_id: string
          enabled: number
          delivery_mode: string
          notify_on: string
          send_intermediate: number
          skip_non_workdays: number
          targets_json: string
          created_by_union_id?: string | null
          created_by_name?: string | null
          run_as_union_id?: string | null
          delegate_creator_identity?: number | null
        }
      | undefined
    return row ? this.hydrateScheduleBinding(row) : undefined
  }

  upsertScheduleBinding(raw: unknown): LarkScheduleBinding {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const parsed = parseScheduleBinding(raw)
    const existing = this.getScheduleBinding(parsed.scheduleId)
    const hasCreatedByUnionId = Object.prototype.hasOwnProperty.call(obj, 'createdByUnionId')
    const hasCreatedByName = Object.prototype.hasOwnProperty.call(obj, 'createdByName')
    const hasRunAsUnionId = Object.prototype.hasOwnProperty.call(obj, 'runAsUnionId')
    const hasDelegateCreatorIdentity = Object.prototype.hasOwnProperty.call(
      obj,
      'delegateCreatorIdentity',
    )

    const createdByUnionId = hasCreatedByUnionId
      ? parsed.createdByUnionId
      : existing?.createdByUnionId
    const createdByName = hasCreatedByName ? parsed.createdByName : existing?.createdByName
    const runAsUnionId = hasRunAsUnionId ? parsed.runAsUnionId : existing?.runAsUnionId
    const delegateCreatorIdentity = hasDelegateCreatorIdentity
      ? parsed.delegateCreatorIdentity === true
      : existing?.delegateCreatorIdentity === true

    const normalized: LarkScheduleBinding = {
      scheduleId: parsed.scheduleId,
      enabled: parsed.enabled,
      targets: parsed.targets,
      deliveryMode: parsed.deliveryMode,
      notifyOn: parsed.notifyOn,
      sendIntermediateMessages: parsed.sendIntermediateMessages,
      ...(parsed.skipNonWorkdays ? { skipNonWorkdays: true } : {}),
      ...(createdByUnionId ? { createdByUnionId } : {}),
      ...(createdByName ? { createdByName } : {}),
      ...(runAsUnionId ? { runAsUnionId } : {}),
      ...(delegateCreatorIdentity ? { delegateCreatorIdentity: true } : {}),
    }
    this.db
      .prepare(
        `INSERT INTO schedule_bindings (
           schedule_id, enabled, delivery_mode, notify_on, send_intermediate, skip_non_workdays, targets_json,
           created_by_union_id, created_by_name, run_as_union_id, delegate_creator_identity, updated_at_ms
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(schedule_id) DO UPDATE SET
           enabled = excluded.enabled,
           delivery_mode = excluded.delivery_mode,
           notify_on = excluded.notify_on,
           send_intermediate = excluded.send_intermediate,
           skip_non_workdays = excluded.skip_non_workdays,
           targets_json = excluded.targets_json,
           created_by_union_id = excluded.created_by_union_id,
           created_by_name = excluded.created_by_name,
           run_as_union_id = excluded.run_as_union_id,
           delegate_creator_identity = excluded.delegate_creator_identity,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        normalized.scheduleId,
        normalized.enabled ? 1 : 0,
        normalized.deliveryMode,
        normalized.notifyOn,
        normalized.sendIntermediateMessages ? 1 : 0,
        normalized.skipNonWorkdays ? 1 : 0,
        JSON.stringify(normalized.targets),
        normalized.createdByUnionId ?? null,
        normalized.createdByName ?? null,
        normalized.runAsUnionId ?? null,
        normalized.delegateCreatorIdentity ? 1 : 0,
        Date.now(),
      )
    this.scheduleConfigSnapshot()
    return normalized
  }

  deleteScheduleBinding(scheduleId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM schedule_bindings WHERE schedule_id = ?')
      .run(scheduleId)
    const existed = Number(res.changes) > 0
    if (existed) this.scheduleConfigSnapshot()
    return existed
  }

  getRuntimeConcurrencyLimits(): Record<string, number> {
    if (this.runtimeConcurrencyLimitsCache) {
      return { ...this.runtimeConcurrencyLimitsCache }
    }
    const raw = this.db.getMeta(RUNTIME_CONCURRENCY_LIMITS_META_KEY)
    if (!raw) {
      this.runtimeConcurrencyLimitsCache = {}
      return {}
    }
    try {
      this.runtimeConcurrencyLimitsCache = sanitizeRuntimeConcurrencyLimits(JSON.parse(raw))
    } catch {
      this.runtimeConcurrencyLimitsCache = {}
    }
    return { ...this.runtimeConcurrencyLimitsCache }
  }

  setRuntimeConcurrencyLimit(runtimeKey: string, limit: number | null): Record<string, number> {
    const key = normalizeRuntimeConcurrencyKey(runtimeKey)
    const parsed = parseRuntimeConcurrencyLimit(limit)
    const next = this.getRuntimeConcurrencyLimits()
    if (parsed === null) {
      delete next[key]
    } else {
      next[key] = parsed
    }
    if (Object.keys(next).length === 0) {
      this.db.deleteMeta(RUNTIME_CONCURRENCY_LIMITS_META_KEY)
    } else {
      this.db.setMeta(RUNTIME_CONCURRENCY_LIMITS_META_KEY, JSON.stringify(next))
    }
    this.runtimeConcurrencyLimitsCache = { ...next }
    this.scheduleConfigSnapshot()
    return { ...next }
  }

  /**
   * Writes a read-only disaster recovery snapshot of low-frequency configuration tables.
   * Debounced on normal mutations so config backup stays off the hot path.
   */
  flushConfigSnapshot(): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer)
      this.snapshotTimer = null
    }
    if (!this.db.isOpen || this.db.readOnly || this.db.dbPath === ':memory:') return
    this.snapshotDirty = false
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
      const secret = this.db.getMeta('viewer_ticket_secret')
      const runtimeConcurrencyLimits = this.getRuntimeConcurrencyLimits()
      const collabTeams = this.collabTeamHooks?.listTeams() ?? []
      const collabTeamBindings = this.collabTeamHooks?.listBindings() ?? []
      const payload = {
        version: 1,
        exportedAtMs: Date.now(),
        ...(secret ? { viewerTicketSecret: secret } : {}),
        ...(Object.keys(runtimeConcurrencyLimits).length > 0 ? { runtimeConcurrencyLimits } : {}),
        bots: this.listBots(),
        groups: this.listGroups(),
        ...(collabTeams.length > 0 ? { collabTeams } : {}),
        ...(collabTeamBindings.length > 0 ? { collabTeamBindings } : {}),
        listenerTemplates: this.listListenerTemplates(),
        scheduleBindings: this.listScheduleBindings(),
      }
      const snapshotPath = join(this.dataDir, CONFIG_SNAPSHOT_FILENAME)
      const tmpPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      renameSync(tmpPath, snapshotPath)
      tightenFileMode(snapshotPath, 0o600)
    } catch {
      // Best-effort snapshot must never break primary SQLite transaction semantics.
    }
  }

  dispose(): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer)
      this.snapshotTimer = null
    }
    if (this.snapshotDirty) {
      this.flushConfigSnapshot()
    }
  }

  scheduleConfigSnapshot(): void {
    if (this.db.readOnly || this.db.dbPath === ':memory:') return
    this.snapshotDirty = true
    if (this.snapshotTimer) return
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null
      this.flushConfigSnapshot()
    }, SNAPSHOT_DEBOUNCE_MS)
    this.snapshotTimer.unref?.()
  }

  private hydrateScheduleBinding(row: {
    schedule_id: string
    enabled: number
    delivery_mode: string
    notify_on: string
    send_intermediate: number
    skip_non_workdays?: number
    targets_json: string
    created_by_union_id?: string | null
    created_by_name?: string | null
    run_as_union_id?: string | null
    delegate_creator_identity?: number | null
  }): LarkScheduleBinding {
    let targets: LarkScheduleTarget[] = []
    try {
      const parsed = JSON.parse(row.targets_json)
      if (Array.isArray(parsed)) targets = parsed as LarkScheduleTarget[]
    } catch {
      targets = []
    }
    const createdByUnionId = row.created_by_union_id?.trim() || undefined
    const createdByName = row.created_by_name?.trim() || undefined
    const runAsUnionId = row.run_as_union_id?.trim() || undefined
    return {
      scheduleId: row.schedule_id,
      enabled: row.enabled === 1,
      targets,
      deliveryMode: row.delivery_mode === 'thread' ? 'thread' : 'chat',
      notifyOn:
        row.notify_on === 'always' || row.notify_on === 'error_only'
          ? row.notify_on
          : 'non_empty',
      sendIntermediateMessages: row.send_intermediate === 1,
      ...(row.skip_non_workdays === 1 ? { skipNonWorkdays: true } : {}),
      ...(createdByUnionId ? { createdByUnionId } : {}),
      ...(createdByName ? { createdByName } : {}),
      ...(runAsUnionId ? { runAsUnionId } : {}),
      ...(row.delegate_creator_identity === 1 ? { delegateCreatorIdentity: true } : {}),
    }
  }
}
