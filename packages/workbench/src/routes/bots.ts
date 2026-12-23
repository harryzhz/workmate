import {
  buildDefaultNewBotSettings,
  resolveEffectiveWorkspaceName,
  toPublicBotView,
  type LarkBotConfig,
  type LarkBotStatus,
} from '@workmate/channel-lark'
import type { LarkBridgeManager } from '../bridge-manager.js'
import { DreamingAlreadyRunningError } from '../dreaming-service.js'
import { assertExistingWorkingDirectory } from '../fs-browser.js'
import { inspectChatTopicSurfaceState } from '../topics/topic-surface-state.js'
import type { GeneratePromptInput, PromptGenerationTarget } from '../prompt-generator-service.js'
import {
  requireDestructiveAdminCliApproval,
  resolveAdminCliBootstrapApproval,
  resolveAdminCliBotPrivilegeApproval,
} from './admin-cli-guard.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'
import { removeUnusedChatTab, tabHandoffConflict } from './topic-cleanup.js'

async function buildBotRecordView(
  manager: LarkBridgeManager,
  bot: LarkBotConfig,
  statuses: ReadonlyMap<string, LarkBotStatus>,
  memoryCounts: ReadonlyMap<string, number>,
) {
  const allowedUserProfiles =
    typeof manager.hydrateAllowedUserProfiles === 'function'
      ? await manager.hydrateAllowedUserProfiles(bot)
      : bot.allowedUserProfiles
  const adminUserProfiles =
    typeof manager.hydrateAdminUserProfiles === 'function'
      ? await manager.hydrateAdminUserProfiles(bot)
      : bot.adminUserProfiles
  const substituteSenderProfiles =
    typeof manager.hydrateSubstituteSenderProfiles === 'function'
      ? await manager.hydrateSubstituteSenderProfiles(bot)
      : bot.substituteMode.senderProfiles
  const refreshed = manager.store.getBot(bot.id) ?? bot
  const rawDreamState = manager.store.getDreamState?.(refreshed.id)
  const lastDreamSession = rawDreamState?.lastSessionId
    ? manager.store
        .listDreamSessions?.()
        .find((s) => s.sessionId === rawDreamState.lastSessionId)
    : undefined
  const dreamState = rawDreamState
    ? {
        ...rawDreamState,
        ...(lastDreamSession?.proactiveStats
          ? {
              proactiveStats: lastDreamSession.proactiveStats,
              backlogRemaining: lastDreamSession.proactiveStats.backlogRemaining,
            }
          : {}),
      }
    : undefined
  const publicBot = toPublicBotView(refreshed)
  return {
    ...publicBot,
    allowedUserProfiles,
    adminUserProfiles,
    substituteMode: {
      ...publicBot.substituteMode,
      senderProfiles: substituteSenderProfiles,
    },
    avatarUrl: statuses.get(refreshed.id)?.avatarUrl || refreshed.avatarUrl || '',
    effectiveWorkspaceName:
      typeof manager.store.resolveBotWorkspaceName === 'function'
        ? manager.store.resolveBotWorkspaceName(refreshed)
        : resolveEffectiveWorkspaceName(refreshed),
    configuredGroupCount: manager.store.listGroups(refreshed.id).length,
    activeMemoryCount: memoryCounts.get(refreshed.id) ?? 0,
    status: statuses.get(refreshed.id),
    ...(dreamState ? { dreamState } : {}),
  }
}

export const botRoutes: readonly LarkRouteDefinition[] = [
  // ── Listener Templates ─────────────────────────────────────────────────
  {
    method: 'GET',
    pattern: '/listener-templates',
    policy: 'owner_or_cli',
    handler: ({ manager }) => ok({ ok: true, templates: manager.store.listListenerTemplates() }),
  },
  {
    method: 'POST',
    pattern: '/listener-templates',
    policy: 'console_admin',
    handler: ({ manager }) => ok({ ok: true, templates: manager.store.resetListenerTemplates() }),
  },

  // ── AI-Assisted Role / Listener Prompt Generation ──────────────────────
  {
    method: 'POST',
    pattern: '/generate-prompt',
    policy: 'console_admin',
    handler: async ({ manager, request }) => {
      if (typeof manager.generatePrompt !== 'function') {
        return ok({ ok: false, error: 'prompt_generator_unavailable' }, 503)
      }
      const body = bodyRecord(request.body)
      const kind = body.kind === 'role' || body.kind === 'listener' ? body.kind : undefined
      if (!kind) {
        return ok({ ok: false, error: 'kind must be "role" or "listener"' }, 400)
      }
      const description = typeof body.description === 'string' ? body.description.trim() : ''
      if (!description) {
        return ok({ ok: false, error: '请先输入简短的需求描述' }, 400)
      }

      let target: PromptGenerationTarget = { kind: 'auto' }
      const rawTarget =
        body.target && typeof body.target === 'object' && !Array.isArray(body.target)
          ? (body.target as Record<string, unknown>)
          : undefined
      if (rawTarget?.kind === 'model') {
        const provider = typeof rawTarget.provider === 'string' ? rawTarget.provider.trim() : ''
        const model = typeof rawTarget.model === 'string' ? rawTarget.model.trim() : ''
        target = {
          kind: 'model',
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        }
      } else if (rawTarget?.kind === 'runtime') {
        const agentPreset =
          typeof rawTarget.agentPreset === 'string' ? rawTarget.agentPreset.trim() : ''
        if (!agentPreset) {
          return ok({ ok: false, error: '请选择有效的 Agent 运行时' }, 400)
        }
        const runtimeProfileId =
          typeof rawTarget.runtimeProfileId === 'string' ? rawTarget.runtimeProfileId.trim() : ''
        const model = typeof rawTarget.model === 'string' ? rawTarget.model.trim() : ''
        const reasoningEffort =
          typeof rawTarget.reasoningEffort === 'string' ? rawTarget.reasoningEffort.trim() : ''
        target = {
          kind: 'runtime',
          agentPreset,
          ...(runtimeProfileId ? { runtimeProfileId } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        }
      }

      const rawContext =
        body.context && typeof body.context === 'object' && !Array.isArray(body.context)
          ? (body.context as Record<string, unknown>)
          : undefined
      const roleMode =
        rawContext?.roleMode === 'bot' ||
        rawContext?.roleMode === 'append' ||
        rawContext?.roleMode === 'override'
          ? rawContext.roleMode
          : undefined

      const genInput: GeneratePromptInput = {
        kind,
        description,
        target,
        ...(typeof body.botId === 'string' && body.botId.trim() ? { botId: body.botId.trim() } : {}),
        ...(typeof body.chatId === 'string' && body.chatId.trim()
          ? { chatId: body.chatId.trim() }
          : {}),
        ...(rawContext
          ? {
              context: {
                ...(typeof rawContext.botName === 'string' ? { botName: rawContext.botName } : {}),
                ...(typeof rawContext.botDescription === 'string'
                  ? { botDescription: rawContext.botDescription }
                  : {}),
                ...(typeof rawContext.chatName === 'string' ? { chatName: rawContext.chatName } : {}),
                ...(roleMode ? { roleMode } : {}),
                ...(typeof rawContext.baseRoleName === 'string'
                  ? { baseRoleName: rawContext.baseRoleName }
                  : {}),
                ...(typeof rawContext.baseRolePrompt === 'string'
                  ? { baseRolePrompt: rawContext.baseRolePrompt }
                  : {}),
                ...(typeof rawContext.currentName === 'string'
                  ? { currentName: rawContext.currentName }
                  : {}),
                ...(typeof rawContext.currentPrompt === 'string'
                  ? { currentPrompt: rawContext.currentPrompt }
                  : {}),
              },
            }
          : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      }

      const generated = await manager.generatePrompt(genInput)
      return ok({ ok: true, ...generated })
    },
  },

  // ── Bots & Auto-Create / Import ────────────────────────────────────────
  {
    method: 'GET',
    pattern: '/bots',
    policy: 'owner_or_cli',
    handler: async ({ manager }) => {
      await Promise.all(
        manager.store.listBots().map(async (bot) => {
          if (bot.enabled && (!bot.avatarUrl.trim() || !bot.description.trim())) {
            await manager.ensureBotProfileHydrated?.(bot.id)
          }
        }),
      )
      const statuses = new Map(manager.listBotStatuses().map((s) => [s.botId, s]))
      const memoryCounts = manager.memory?.countActiveByBot?.() ?? new Map<string, number>()
      const bots = await Promise.all(
        manager.store.listBots().map((bot) => buildBotRecordView(manager, bot, statuses, memoryCounts)),
      )
      return ok({ ok: true, bots })
    },
  },
  {
    method: 'GET',
    pattern: '/bots/:botId',
    policy: 'owner_or_cli',
    handler: async ({ manager, params }) => {
      const botId = params.botId!
      const existing = manager.store.getBot(botId)
      if (!existing) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      if (existing.enabled && (!existing.avatarUrl.trim() || !existing.description.trim())) {
        await manager.ensureBotProfileHydrated?.(existing.id)
      }
      const statuses = new Map(manager.listBotStatuses().map((s) => [s.botId, s]))
      const memoryCounts = manager.memory?.countActiveByBot?.() ?? new Map<string, number>()
      const bot = await buildBotRecordView(manager, existing, statuses, memoryCounts)
      return ok({ ok: true, bot })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/auto-create',
    policy: 'console_admin',
    handler: async ({ manager, request, auth }) => {
      const body = bodyRecord(request.body)
      if (auth.isAdminCliSession && auth.adminCli) {
        const approval = resolveAdminCliBotPrivilegeApproval(undefined, body)
        if (approval) {
          const denied = await requireDestructiveAdminCliApproval(
            manager,
            auth.adminCli,
            approval,
            request.signal,
          )
          if (denied) return denied
        }
      }
      const job = await manager.startAutoCreateBot(body)
      return ok({ ok: true, job })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/import-existing',
    policy: 'console_admin',
    handler: async ({ manager, request, auth }) => {
      const body = bodyRecord(request.body)
      if (auth.isAdminCliSession && auth.adminCli) {
        const approval = resolveAdminCliBotPrivilegeApproval(undefined, body)
        if (approval) {
          const denied = await requireDestructiveAdminCliApproval(
            manager,
            auth.adminCli,
            approval,
            request.signal,
          )
          if (denied) return denied
        }
      }
      const { bot: saved, eventSync } = await manager.importExistingOpenPlatformBot(body)
      return ok({ ok: true, bot: toPublicBotView(saved), ...(eventSync ? { eventSync } : {}) }, 201)
    },
  },
  {
    method: 'POST',
    pattern: '/bots',
    policy: 'console_admin',
    handler: async ({ manager, request, auth }) => {
      const body = bodyRecord(request.body)
      const requestedId = typeof body.id === 'string' ? body.id.trim() : ''
      const prev = requestedId ? manager.store.getBot(requestedId) : undefined
      if (auth.isAdminCliSession && auth.adminCli) {
        const approval = resolveAdminCliBotPrivilegeApproval(prev, body, {
          manualCredentials: !prev,
        })
        if (approval) {
          const denied = await requireDestructiveAdminCliApproval(
            manager,
            auth.adminCli,
            approval,
            request.signal,
          )
          if (denied) return denied
        }
      }
      assertExistingWorkingDirectory(
        typeof body.defaultWorkingDir === 'string' ? body.defaultWorkingDir : '',
      )
      const existedBefore = Boolean(prev)
      let createPayload: Record<string, unknown> = body
      if (!existedBefore) {
        const availableRuntimes = await manager.runtimes.list().catch(() => [])
        const availableRuntimeIds = availableRuntimes.filter((r) => !r.broken).map((r) => r.id)
        const preset = typeof body.agentPreset === 'string' ? body.agentPreset.trim() : undefined
        const profileId =
          typeof body.runtimeProfileId === 'string' ? body.runtimeProfileId.trim() : undefined
        const defaults = buildDefaultNewBotSettings({
          availableRuntimeIds,
          ...(preset ? { defaultAgentPreset: preset } : {}),
          ...(profileId ? { defaultProfileId: profileId } : {}),
        })
        createPayload = {
          ...defaults,
          ...body,
          ...(body.substituteMode &&
          typeof body.substituteMode === 'object' &&
          !Array.isArray(body.substituteMode)
            ? {
                substituteMode: {
                  ...defaults.substituteMode,
                  ...(body.substituteMode as Record<string, unknown>),
                },
              }
            : {}),
          ...(body.router && typeof body.router === 'object' && !Array.isArray(body.router)
            ? { router: { ...defaults.router, ...(body.router as Record<string, unknown>) } }
            : {}),
          ...(body.experimental &&
          typeof body.experimental === 'object' &&
          !Array.isArray(body.experimental)
            ? {
                experimental: {
                  ...defaults.experimental,
                  ...(body.experimental as Record<string, unknown>),
                  ...(typeof (body.experimental as Record<string, unknown>).dreaming === 'object' &&
                  (body.experimental as Record<string, unknown>).dreaming !== null &&
                  !Array.isArray((body.experimental as Record<string, unknown>).dreaming)
                    ? {
                        dreaming: {
                          ...defaults.experimental.dreaming,
                          ...((body.experimental as Record<string, unknown>).dreaming as Record<
                            string,
                            unknown
                          >),
                        },
                      }
                    : {}),
                  ...(typeof (body.experimental as Record<string, unknown>).proactive === 'object' &&
                  (body.experimental as Record<string, unknown>).proactive !== null &&
                  !Array.isArray((body.experimental as Record<string, unknown>).proactive)
                    ? {
                        proactive: {
                          ...defaults.experimental.proactive,
                          ...((body.experimental as Record<string, unknown>).proactive as Record<
                            string,
                            unknown
                          >),
                        },
                      }
                    : {}),
                },
              }
            : {}),
        }
      }
      const saved = manager.store.upsertBot(createPayload)
      const hasManualDescription = Boolean(saved.description.trim())
      const platformSync = hasManualDescription
        ? await manager.platform.syncBotBaseInfo(saved.larkAppId, {
            name: saved.name,
            description: saved.description,
          })
        : undefined
      await manager.syncBot(saved.id, {
        preserveLocalDescription: hasManualDescription && !platformSync?.synced,
      })
      if (!saved.description.trim() || !saved.avatarUrl.trim()) {
        await manager.ensureBotProfileHydrated?.(saved.id)
      }
      if (!existedBefore && saved.adminUsers.length === 0) {
        await manager.ensureDefaultCreatorAdmin?.(saved.id)
      }
      const refreshed = manager.store.getBot(saved.id) ?? saved
      manager.sessionViewer?.invalidateAccess()
      return ok(
        {
          ok: true,
          bot: toPublicBotView(refreshed),
          ...(platformSync ? { platformSync } : {}),
        },
        201,
      )
    },
  },
  {
    method: 'PUT',
    pattern: '/bots/:botId',
    policy: 'console_admin',
    adminCliBootstrapApproval: ({ manager, request, params }) => {
      const botId = params.botId ?? ''
      const prev = manager.store?.getBot?.(botId)
      const liveAvatarUrl = manager
        .listBotStatuses?.()
        .find((s) => s.botId === botId)?.avatarUrl
      return resolveAdminCliBootstrapApproval(prev, bodyRecord(request.body), {
        ...(liveAvatarUrl ? { liveAvatarUrl } : {}),
      })
    },
    handler: async ({ manager, request, params, auth }) => {
      const botId = params.botId!
      const prev = manager.store.getBot(botId)
      const body = bodyRecord(request.body)
      if (auth.isAdminCliBootstrap && prev) {
        const saved = manager.store.upsertBot(
          { ...prev, adminCliControlEnabled: true },
          { preserveUninitializedAdmins: true },
        )
        await manager.syncBot(saved.id)
        manager.sessionViewer?.invalidateAccess()
        const refreshed = manager.store.getBot(saved.id) ?? saved
        return ok({ ok: true, bot: toPublicBotView(refreshed) })
      }
      if (auth.isAdminCliSession && auth.adminCli) {
        const approval = resolveAdminCliBotPrivilegeApproval(prev, body, {
          manualCredentials: !prev,
        })
        if (approval) {
          const denied = await requireDestructiveAdminCliApproval(
            manager,
            auth.adminCli,
            approval,
            request.signal,
          )
          if (denied) return denied
        }
      }
      const nextDefaultDir =
        typeof body.defaultWorkingDir === 'string'
          ? body.defaultWorkingDir
          : prev?.defaultWorkingDir
      assertExistingWorkingDirectory(nextDefaultDir ?? '')
      const saved = manager.store.upsertBot({ ...body, id: botId })
      const descChanged = !prev || prev.description !== saved.description
      const profileChanged = !prev || prev.name !== saved.name || descChanged
      const platformSync = profileChanged
        ? await manager.platform.syncBotBaseInfo(saved.larkAppId, {
            name: saved.name,
            description: saved.description,
          })
        : undefined
      await manager.syncBot(saved.id, {
        preserveLocalDescription:
          descChanged && Boolean(saved.description.trim()) && !platformSync?.synced,
      })
      manager.sessionViewer?.invalidateAccess()
      const refreshed = manager.store.getBot(saved.id) ?? saved
      return ok({
        ok: true,
        bot: toPublicBotView(refreshed),
        ...(platformSync ? { platformSync } : {}),
      })
    },
  },
  {
    method: 'DELETE',
    pattern: '/bots/:botId',
    policy: 'console_admin_destructive',
    destructiveApproval: ({ manager, params }) => {
      const botId = params.botId ?? ''
      const target = manager.store?.getBot?.(botId)
      return {
        toolName: 'console-admin:delete-bot',
        reason: target
          ? `删除数字伙伴「${target.name}」（${botId}）及其关联配置`
          : `删除数字伙伴「${botId}」及其关联配置`,
      }
    },
    handler: async ({ manager, params }) => {
      const botId = params.botId!
      const removal = manager.topicBoard?.beginRemoval?.(botId)
      if (removal === null) {
        return ok({ ok: false, error: '看板操作进行中，已保留配置，请稍后重试' }, 409)
      }
      const cleanupService = removal ?? manager.topicBoard
      try {
        const affectedBoards = manager.store.topicBoardRepo?.listBoards?.(botId, { includeBoundGroups: true }) ?? []
        // Check all bound chats before removing any Pin or Tab in a different chat.
        for (const board of affectedBoards) {
          if (!board.chatTabId && !board.chatTabUrl) continue
          const remaining = inspectChatTopicSurfaceState(manager.store, board.chatId, botId)
          const conflict = tabHandoffConflict(manager.store.topicBoardRepo, board, botId, remaining)
          if (conflict) return ok({ ok: false, error: conflict }, 409)
        }
        let warning: string | undefined
        for (const board of affectedBoards) {
          const remaining = inspectChatTopicSurfaceState(manager.store, board.chatId, botId)
          if (!remaining.anyBoardEnabled && manager.store.topicBoardRepo.needsPinCleanup(board)) {
            if (!cleanupService) {
              return ok({ ok: false, error: '看板服务不可用，未删除数字伙伴，请稍后重试', warning }, 503)
            }
            const cleanup = await cleanupService.unpinBoard(board.chatId, botId)
            warning ??= cleanup.warning
            if (!cleanup.ok) {
              return ok({ ok: false, error: `未删除数字伙伴。${cleanup.error}，请重试`, warning }, 409)
            }
          }
          const tabError = await removeUnusedChatTab(cleanupService, board, remaining, botId)
          if (tabError) {
            return ok({ ok: false, error: `未删除数字伙伴。${tabError}，请重试`, warning }, 409)
          }
        }
        const existed = manager.store.deleteBot(botId)
        await manager.syncBot(botId)
        manager.sessionViewer?.invalidateAccess()
        return ok({ ok: existed, ...(warning ? { warning } : {}) }, existed ? 200 : 404)
      } finally {
        removal?.release()
      }
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/toggle',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const botId = params.botId!
      const bot = manager.store.getBot(botId)
      if (!bot) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      if (!bot.enabled) {
        assertExistingWorkingDirectory(bot.defaultWorkingDir)
      }
      const updated = manager.store.upsertBot(
        { ...bot, enabled: !bot.enabled },
        { preserveUninitializedAdmins: true },
      )
      await manager.syncBot(updated.id)
      manager.sessionViewer?.invalidateAccess()
      return ok({ ok: true, bot: toPublicBotView(updated) })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/reconnect',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const botId = params.botId!
      const bot = manager.store.getBot(botId)
      if (!bot) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      if (bot.enabled) {
        assertExistingWorkingDirectory(bot.defaultWorkingDir)
      }
      await manager.syncBot(bot.id)
      return ok({ ok: true })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/avatar',
    policy: 'console_admin',
    maxBodyBytes: 8 * 1024 * 1024,
    handler: async ({ manager, request, params }) => {
      const botId = params.botId!
      const bot = manager.store.getBot(botId)
      if (!bot) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      const body = bodyRecord(request.body)
      const rawBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : ''
      const stripped = rawBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
      if (!stripped) {
        return ok({ ok: false, error: '缺少头像图片数据（dataBase64）' }, 400)
      }
      const bytes = Buffer.from(stripped, 'base64')
      if (bytes.byteLength === 0) {
        return ok({ ok: false, error: '头像图片内容为空或 Base64 格式无效' }, 400)
      }
      if (bytes.byteLength > 5 * 1024 * 1024) {
        return ok({ ok: false, error: '头像图片不能超过 5 MB' }, 400)
      }
      const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : undefined
      const result = await manager.platform.uploadAndSyncBotAvatar(bot.larkAppId, bytes, fileName)
      if (!result.synced || !result.avatarUrl) {
        return ok(
          { ok: false, error: result.message || '上传并更新飞书应用头像失败' },
          400,
        )
      }
      manager.store.upsertBot(
        { ...bot, avatarUrl: result.avatarUrl },
        { preserveUninitializedAdmins: true },
      )
      await manager.syncBotProfile?.(botId).catch(() => {})
      const refreshed = manager.store.getBot(botId) ?? { ...bot, avatarUrl: result.avatarUrl }
      const finalAvatarUrl = refreshed.avatarUrl || result.avatarUrl
      return ok({
        ok: true,
        avatarUrl: finalAvatarUrl,
        bot: toPublicBotView({ ...refreshed, avatarUrl: finalAvatarUrl }),
      })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/sync-profile',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const profile = await manager.syncBotProfile(params.botId!)
      if (!profile) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      return ok({ ok: true, profile })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/sync-events',
    policy: 'console_admin',
    handler: async ({ manager, request, params }) => {
      const botId = params.botId!
      const existing = manager.store.getBot(botId)
      if (!existing) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      const body = bodyRecord(request.body)
      const callbacksOnly = body.callbacksOnly === true
      const { result, cardCallback } = await manager.syncBotBaselineEvents(botId, {
        ...(callbacksOnly ? { callbacksOnly: true } : {}),
      })
      const statuses = new Map(manager.listBotStatuses().map((s) => [s.botId, s]))
      const memoryCounts = manager.memory?.countActiveByBot?.() ?? new Map<string, number>()
      const bot = await buildBotRecordView(
        manager,
        manager.store.getBot(botId) ?? existing,
        statuses,
        memoryCounts,
      )
      return ok({
        ok: true,
        result,
        ...(cardCallback ? { cardCallback } : {}),
        bot,
      })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/sync-chats',
    policy: 'console_admin',
    handler: async ({ manager, params }) => {
      const chats = await manager.syncJoinedChats(params.botId!)
      return ok({ ok: true, count: chats.length })
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/dream',
    policy: 'console_admin',
    handler: async ({ manager, request, params }) => {
      const botId = params.botId!
      const bot = manager.store.getBot(botId)
      if (!bot) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      if (!manager.dreaming) {
        return ok({ ok: false, error: 'dreaming_service_unavailable' }, 400)
      }
      const body = bodyRecord(request.body) as {
        force?: boolean
        includeRuleReflection?: boolean
        wait?: boolean
      }
      const opts = {
        force: body.force !== false,
        ...(body.includeRuleReflection !== undefined
          ? { includeRuleReflection: Boolean(body.includeRuleReflection) }
          : {}),
      }
      if (body.wait === true) {
        try {
          const dreamState = await manager.dreaming.runForBot(botId, opts)
          return ok({ ok: true, accepted: false, dreamState }, 200)
        } catch (err) {
          if (err instanceof DreamingAlreadyRunningError) {
            return ok(
              {
                ok: false,
                error: 'dreaming_already_running',
                dreamState: manager.store.getDreamState(botId),
              },
              409,
            )
          }
          throw err
        }
      }
      const started = manager.dreaming.startForBot(botId, opts)
      if (started.alreadyRunning) {
        return ok(
          {
            ok: false,
            error: 'dreaming_already_running',
            dreamState: started.dreamState,
          },
          409,
        )
      }
      return ok({ ok: true, accepted: true, dreamState: started.dreamState }, 202)
    },
  },
  {
    method: 'POST',
    pattern: '/bots/:botId/dream/cancel',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const botId = params.botId!
      const bot = manager.store.getBot(botId)
      if (!bot) {
        return ok({ ok: false, error: 'bot_not_found' }, 404)
      }
      if (!manager.dreaming) {
        return ok({ ok: false, error: 'dreaming_service_unavailable' }, 400)
      }
      const result = manager.dreaming.cancelForBot(botId)
      return ok({
        ok: true,
        cancelled: result.cancelled,
        ...(result.dreamState ? { dreamState: result.dreamState } : {}),
      })
    },
  },
  {
    method: 'GET',
    pattern: '/bots/:botId/users/search',
    policy: 'owner_or_cli',
    handler: async ({ manager, url, params }) => {
      const q = url.searchParams.get('q') ?? ''
      const users = await manager.searchUsers(params.botId!, q)
      return ok({ ok: true, users })
    },
  },
]
