import { assertExistingWorkingDirectory } from '../fs-browser.js'
import {
  assertCliGroupReadScope,
  filterGroupsForCliScope,
  resolveCliCallerScope,
} from './cli-scope.js'
import { bodyRecord, ok, type LarkRouteDefinition } from './router.js'

export const groupRoutes: readonly LarkRouteDefinition[] = [
  {
    method: 'GET',
    pattern: '/groups',
    policy: 'owner_or_cli',
    handler: ({ manager, url, request, auth }) => {
      const requestedBotId = url.searchParams.get('botId')?.trim() || undefined
      const scope = resolveCliCallerScope(manager, request, auth)
      if (scope.enforced) {
        if (scope.unresolved || !scope.botId || (requestedBotId && requestedBotId !== scope.botId)) {
          return ok({ ok: true, groups: [] })
        }
        const groups = filterGroupsForCliScope(scope, manager.store.listGroupViews(scope.botId))
        return ok({ ok: true, groups })
      }
      const groups = manager.store.listGroupViews(requestedBotId)
      return ok({ ok: true, groups })
    },
  },
  {
    method: 'GET',
    pattern: '/groups/:botId/:chatId',
    policy: 'owner_or_cli',
    handler: ({ manager, params, request, auth }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const scope = resolveCliCallerScope(manager, request, auth)
      const denied = assertCliGroupReadScope(scope, { botId, chatId, requireSameChat: false })
      if (denied) return denied
      const group = manager.store.listGroupViews(botId).find((g) => g.chatId === chatId)
      if (!group) {
        return ok({ ok: false, error: 'group_not_found' }, 404)
      }
      return ok({ ok: true, group })
    },
  },
  {
    method: 'POST',
    pattern: '/sync-chats',
    policy: 'console_admin',
    handler: async ({ manager }) => {
      const chats = await manager.syncJoinedChats()
      const groups = manager.store.listGroupViews()
      return ok({ ok: true, syncedCount: chats.length, groups })
    },
  },
  {
    method: 'GET',
    pattern: '/groups/:botId/:chatId/members',
    policy: 'owner_or_cli',
    handler: async ({ manager, url, params, request, auth }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const scope = resolveCliCallerScope(manager, request, auth)
      const denied = assertCliGroupReadScope(scope, { botId, chatId, requireSameChat: true })
      if (denied) return denied
      const rawQuery = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '')
        .trim()
        .toLowerCase()
      const skipAvatars = url.searchParams.get('includeAvatars') === '0'
      const allMembers = skipAvatars
        ? await manager.listGroupMembers(botId, chatId, { includeAvatars: false })
        : await manager.listGroupMembers(botId, chatId)
      const members = rawQuery
        ? allMembers.filter((m) =>
            [m.name, m.email ?? '', m.openId].some((field) =>
              field.toLowerCase().includes(rawQuery),
            ),
          )
        : allMembers
      return ok({ ok: true, members })
    },
  },
  {
    method: 'PUT',
    pattern: '/groups/:botId/:chatId',
    policy: 'console_admin',
    handler: async ({ manager, request, params }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const body = bodyRecord(request.body)
      const existingGroup = manager.store.getGroup(botId, chatId)
      const nextWorkingDir =
        typeof body.workingDir === 'string' ? body.workingDir : existingGroup?.workingDir ?? ''
      const nextEnabled =
        typeof body.enabled === 'boolean' ? body.enabled : existingGroup?.enabled ?? true
      if (nextWorkingDir.trim()) {
        assertExistingWorkingDirectory(nextWorkingDir)
      } else if (nextEnabled) {
        const bot = manager.store.getBot(botId)
        if (bot) {
          assertExistingWorkingDirectory(bot.defaultWorkingDir, '继承的智能体工作目录')
        }
      }
      const { syncLocalPeers, ...groupPatch } = body
      const saved = manager.store.upsertGroup({ ...groupPatch, botId, chatId })
      manager.cancelDisabledTurns?.(botId, chatId)
      await manager.syncGroupWorkspace(botId, chatId)
      const syncedLocalBotIds =
        syncLocalPeers === true && saved.collab
          ? await manager.peerCollab.syncLocalPeerGroupConfigs(botId, chatId, saved.collab)
          : []
      for (const peerBotId of syncedLocalBotIds) {
        await manager.syncGroupWorkspace(peerBotId, chatId).catch(() => {})
      }
      manager.sessionViewer?.invalidateAccess()
      return ok({
        ok: true,
        group: saved,
        ...(syncedLocalBotIds.length > 0 ? { syncedLocalBotIds } : {}),
        listenerTemplates: manager.store.listListenerTemplates(),
      })
    },
  },
  {
    method: 'DELETE',
    pattern: '/groups/:botId/:chatId',
    policy: 'console_admin',
    handler: ({ manager, params }) => {
      const botId = params.botId!
      const chatId = params.chatId!
      const deleted = manager.store.deleteGroup(botId, chatId)
      manager.cancelDisabledTurns?.(botId, chatId)
      manager.sessionViewer?.invalidateAccess()
      return ok(
        deleted ? { ok: true } : { ok: false, error: 'group_not_found' },
        deleted ? 200 : 404,
      )
    },
  },
]
